import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { decideProbe, initialCondition } from '../src/decide.js';
import { displayUrl } from '../src/net.js';
import { fetchProbe, parseAcceptedStatuses, statusAccepted } from '../src/probe.js';

test('matches an inclusive range and a comma-separated list', () => {
  const range = parseAcceptedStatuses('200-399');
  assert.equal(statusAccepted(200, range), true);
  assert.equal(statusAccepted(399, range), true);
  assert.equal(statusAccepted(400, range), false);

  const list = parseAcceptedStatuses('200, 204, 301');
  assert.equal(statusAccepted(200, list), true);
  assert.equal(statusAccepted(204, list), true);
  assert.equal(statusAccepted(301, list), true);
  assert.equal(statusAccepted(202, list), false);
});

test('a redirect is a probe failure even when the status is in the accepted range', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    if (req.url.startsWith('/redirect')) {
      res.writeHead(302, { Location: 'http://127.0.0.1/away' });
      res.end();
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const ranges = parseAcceptedStatuses('200-399');
    const redirect = await fetchProbe(`http://127.0.0.1:${port}/redirect`, { timeoutMs: 1000, ranges });
    assert.deepEqual([redirect.ok, redirect.status], [false, 302]);
    const ok = await fetchProbe(`http://127.0.0.1:${port}/health`, { timeoutMs: 1000, ranges });
    assert.deepEqual([ok.ok, ok.status, ok.certExpiresAt], [true, 204, null]);
    assert.equal(Number.isInteger(ok.durationMs), true);
    assert.equal(hits, 2);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a probe label drops userinfo, the query, and the fragment', () => {
  const label = displayUrl('http://user:pw@127.0.0.1/health?token=secret#x');
  assert.equal(label, 'http://127.0.0.1/health');
  const { events } = decideProbe(
    initialCondition(),
    { ok: false, status: null, error: 'ECONNREFUSED' },
    { probeUrl: 'http://127.0.0.1/health?token=secret', alertAfterSamples: 1, recoverAfterSamples: 1 },
  );
  assert.equal(events[0].target, 'http://127.0.0.1/health');
  assert.equal(events[0].reason, 'ECONNREFUSED http://127.0.0.1/health');
});

async function serve(server, run) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(server.address().port);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

const ANY = parseAcceptedStatuses('200-399');

test('PROBE_HOST sets the Host header and a silent server times out', async () => {
  const hosts = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/hang') return;
    hosts.push(req.headers.host);
    res.end('x'.repeat(1024 * 1024));
  });
  await serve(server, async (port) => {
    const base = `http://127.0.0.1:${port}`;
    await fetchProbe(base, { timeoutMs: 1000, ranges: ANY, host: 'www.example.test' });
    await fetchProbe(base, { timeoutMs: 1000, ranges: ANY });
    assert.deepEqual(hosts, ['www.example.test', `127.0.0.1:${port}`]);
    const hung = await fetchProbe(`${base}/hang`, { timeoutMs: 50, ranges: ANY });
    assert.deepEqual(hung, { ok: false, status: null, error: 'timeout after 50 ms' });
  });
});

function hasOpenssl() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('an https probe checks the PROBE_HOST name and reports the expiry', { skip: !hasOpenssl() }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nginx-monitor-tls-'));
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '10',
      '-subj', '/CN=www.example.test', '-addext', 'subjectAltName=DNS:www.example.test',
      '-keyout', keyFile, '-out', certFile,
    ], { stdio: 'ignore' });
    const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)]);
    let servername;
    const server = https.createServer({ key, cert }, (req, res) => {
      servername = req.socket.servername;
      res.end('ok');
    });
    await serve(server, async (port) => {
      const url = `https://127.0.0.1:${port}/`;
      const named = await fetchProbe(url, { timeoutMs: 2000, ranges: ANY, host: 'www.example.test', ca: cert });
      assert.equal(named.ok, true);
      assert.equal(servername, 'www.example.test');
      const days = (named.certExpiresAt - Date.now()) / 86_400_000;
      assert.ok(days > 9 && days < 11);

      const unnamed = await fetchProbe(url, { timeoutMs: 2000, ranges: ANY, ca: cert });
      assert.equal(unnamed.error, 'ERR_TLS_CERT_ALTNAME_INVALID');
      const untrusted = await fetchProbe(url, { timeoutMs: 2000, ranges: ANY, host: 'www.example.test' });
      assert.equal(untrusted.ok, false);
      assert.match(untrusted.error, /SELF_SIGNED/);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
