import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { loadConfig } from '../src/config.js';
import { lockHistory, readSnapshots, writeHistory } from '../src/history.js';
import { addDaily, hourlyRates, report } from '../src/summary.js';
import { createContext, runCycle, reloadConfig, observeChange } from '../nginx-monitor.js';
import { workerIds } from '../src/nginx-cmd.js';
import { fetchProbe } from '../src/probe.js';
import { createStatusServer } from '../src/status-server.js';
import { decorateAlert } from '../src/slack.js';

const env = { SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/mock' };

async function temporary(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'monitor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'history');
}

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

test('private file secrets reject conflicts and an empty token', async (t) => {
  const file = await temporary(t);
  await writeFile(file, env.SLACK_WEBHOOK_URL + '\n');
  assert.equal(loadConfig({ SLACK_WEBHOOK_URL_FILE: file }).slackWebhookUrl, env.SLACK_WEBHOOK_URL);
  assert.throws(() => loadConfig({ ...env, SLACK_WEBHOOK_URL_FILE: file }));
  await writeFile(file, ' ');
  assert.throws(() => loadConfig({ ...env, STATUS_TOKEN_FILE: file }));
});

test('history recovers from a corrupt primary and Linux excludes duplicate writers', async (t) => {
  const file = await temporary(t);
  const lock = await lockHistory(file);
  if (lock) {
    t.after(() => lock.close());
    await assert.rejects(lockHistory(file));
  }
  await writeHistory(file, { n: 1 }, 5);
  await writeHistory(file, { n: 2 }, 5);
  await writeFile(file, '{');
  assert.deepEqual(await readSnapshots(file), [{ n: 1 }]);
});

test('content checks cap the response and never return the body', async (t) => {
  let body = 'healthy secret';
  const url = await listen(t, http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Mode': 'ready' });
    res.end(body);
  }));
  const probe = (extra) => fetchProbe(url, {
    timeoutMs: 2000, ranges: [[200, 200]], expectedBody: 'healthy',
    expectedType: 'application/json', expectedHeader: 'X-Mode: ready', ...extra,
  });
  assert.equal((await probe()).ok, true);
  assert.equal((await probe({ expectedHeader: 'X-Mode: down' })).ok, false);
  assert.equal((await probe({ expectedType: 'text/plain' })).ok, false);
  body = 'secret';
  const mismatch = await probe();
  assert.equal(mismatch.ok, false);
  assert.doesNotMatch(JSON.stringify(mismatch), /secret/);
  body = 'healthy'.repeat(10000);
  assert.equal((await probe()).mismatch, 'body exceeds 64 KiB');
});

test('status budget includes failed auth and leaves health available', async (t) => {
  const url = await listen(t, createStatusServer({ token: 'token', rateLimit: 1 }));
  assert.equal((await fetch(url + '/status')).status, 401);
  assert.equal((await fetch(url + '/status')).status, 429);
  assert.equal((await fetch(url + '/healthz')).status, 200);
});

test('grouped incidents are durable before the first POST and honor Retry-After', async (t) => {
  const file = await temporary(t);
  let now = 1000;
  const posts = [];
  const config = loadConfig({ ...env, STATUS_LOG_FILE: file, PERSIST_SLACK_QUEUE: 'true',
    SLACK_BLOCKS: 'true', GROUP_ALERTS: 'true', CONNECTION_CAPACITY: '10', ACTIVE_CONNECTIONS_THRESHOLD: '5' });
  const ctx = createContext(config, {
    now: () => now,
    fetchImpl: async (url, options) => {
      if (url !== env.SLACK_WEBHOOK_URL) return new Response(
        'Active connections: 9\nserver accepts handled requests\n 1 1 1\nReading: 0 Writing: 1 Waiting: 8\n');
      posts.push([JSON.parse(options.body), JSON.parse(await readFile(file + '.queue'))]);
      return posts.length === 1 ? new Response('', { status: 429, headers: { 'retry-after': '120' } }) : new Response();
    },
  });
  await runCycle(ctx);
  assert.equal(posts[0][1].length, 2);
  assert.match(posts[0][0].blocks[0].text.text, /capacity.*\n.*\n.*\n\n.*active/s);
  now += 60000;
  await runCycle(ctx);
  assert.equal(posts.length, 1);
  now += 60000;
  await runCycle(ctx);
  assert.equal(posts.length, 2);
  assert.deepEqual(JSON.parse(await readFile(file + '.queue')), []);
});

test('reload preserves the old settings on rejection and updates monitored URLs', () => {
  const ctx = createContext(loadConfig(env));
  assert.throws(() => reloadConfig(ctx, { ...env, PORT: '5555' }));
  assert.equal(ctx.config.port, 3032);
  reloadConfig(ctx, { ...env, STATUS_URL: 'http://localhost/new', REQUEST_RATE_MAX: '12' });
  assert.equal(ctx.config.requestRateMax, 12);
  assert.ok(ctx.urlStates.has('http://localhost/new'));
});

test('worker checks exclude helpers and changes skip the baseline', async () => {
  const ids = await workerIds(9, async (name) => name.endsWith('children') ? '1 2 ' :
    name.includes('/1/') ? 'nginx: worker process' : 'nginx: cache manager');
  assert.deepEqual(ids, ['1']);
  const ctx = createContext(loadConfig(env));
  const events = [];
  for (const value of ['a', 'a', 'b']) observeChange(ctx, events, 'nginx-config', 'file_change', value, false);
  assert.equal(events.length, 1);
  assert.doesNotMatch(JSON.stringify(events), /fingerprint/);
});

test('incident escalation is sent once and flapping is detected on third opening', () => {
  const ctx = createContext(loadConfig({ ...env, ESCALATE_AFTER_MINUTES: '1', SLACK_BLOCKS: 'true' }));
  const key = 'host::probe';
  ctx.openedAt[key] = 0;
  const event = () => ({ kind: 'probe', target: 'host', reason: 'failed' });
  for (let i = 0; i < 2; i++) {
    decorateAlert(ctx, event(), i, 1);
    ctx.stats.delete(key);
  }
  const third = event();
  decorateAlert(ctx, third, 60000, 1);
  assert.equal(third.escalated, true);
  assert.match(third.reason, /flapping/);
  const repeat = event();
  decorateAlert(ctx, repeat, 120000, 1);
  assert.equal(repeat.escalated, undefined);
});

test('UTC rollups carry outages across midnight and expire old days', () => {
  let days = [];
  const end = Date.UTC(2026, 11, 31);
  for (let n = 32; n >= 0; n--) {
    days = addDaily(days, {
      timestamp: new Date(end - n * 86400000).toISOString(),
      statuses: [{ url: 'local', state: 'ok', elapsedSeconds: 1, deltas: { requests: 5 } }],
      probes: [{ ok: n !== 1, durationMs: n }],
    });
  }
  assert.equal(days.length, 30);
  const summary = report(days, 7, end);
  assert.equal(summary.samples, 7);
  assert.equal(summary.mttrSeconds, 86400);
  assert.equal(summary.p50Ms, 3);
  assert.equal(summary.p99Ms, 6);
  assert.equal(hourlyRates(days, end, ['local']).local, 5);
});
