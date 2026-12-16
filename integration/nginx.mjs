// Runs real cycles against a real NGINX container. Slack is replaced in memory.
// Usage: NGINX_CONTAINER=<name> node integration/nginx.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createContext, runCycle } from '../nginx-monitor.js';
import { loadConfig } from '../src/config.js';

const container = process.env.NGINX_CONTAINER;
assert.ok(container, 'NGINX_CONTAINER is required');
const statusUrl = process.env.STATUS_URL || 'http://127.0.0.1/nginx_status';
// Asynchronous, so fetch can notice the connections that NGINX closes meanwhile.
const docker = (...args) => promisify(execFile)('docker', args);
const dir = await mkdtemp(path.join(tmpdir(), 'nginx-monitor-integration-'));
const posts = [];

const connect = (name, env = {}) => createContext(loadConfig({
  SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T/B/X',
  STATUS_URL: statusUrl,
  STATUS_LOG_FILE: path.join(dir, `${name}.json`),
  RECOVER_AFTER_SAMPLES: '1',
  ...env,
}), {
  fetchImpl: async (url, options) => {
    if (!String(url).startsWith('https://hooks.slack.com/')) return fetch(url, options);
    posts.push(JSON.parse(options.body).text.split('\n')[0].split(`${statusUrl} `)[1]);
    return new Response('ok');
  },
});

const ctx = connect('main');

async function cycle(target = ctx) {
  posts.length = 0;
  await runCycle(target);
  return [...posts];
}

async function waitForStatus() {
  for (let i = 0; i < 50; i += 1) {
    const ok = await fetch(statusUrl).then((response) => response.ok, () => false);
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('NGINX did not answer');
}

// NGINX closes idle connections to make room, so each one holds half a request.
// In a single burst it can keep recycling connections it has not read yet and
// drop none. Later rounds meet connections that are already held.
// They are opened inside the container, because a published port can go through
// a proxy that hides the limit.
async function exhaustConnections() {
  await docker('exec', container, 'sh', '-c', `
    for round in 1 2 3; do
      for i in $(seq 20); do
        (printf 'GET / HTTP/1.1\\r\\n'; sleep 5) | nc 127.0.0.1 80 >/dev/null 2>&1 &
      done
      sleep 1
    done
    wait
  `);
  const [, accepts, handled] = /^ *(\d+) (\d+) \d+ *$/m.exec(await (await fetch(statusUrl)).text());
  assert.ok(Number(accepts) > Number(handled), 'the load made NGINX drop connections');
}

try {
  await waitForStatus();
  assert.deepEqual(await cycle(), [], 'a healthy NGINX is quiet');
  assert.equal(ctx.urlStates.get(statusUrl).lastGood.writing, 1);

  const stall = connect('stall', {
    PROBE_URL: 'http://127.0.0.1:8080/',
    REQUEST_STALL_ENABLED: 'true',
    REQUEST_STALL_WINDOWS: '2',
  });
  await cycle(stall);
  for (let i = 0; i < 5; i += 1) await (await fetch(statusUrl)).text();
  assert.deepEqual(await cycle(stall), [], 'outside requests are traffic');
  assert.deepEqual(await cycle(stall), []);
  assert.deepEqual(await cycle(stall), ['stall'], 'a probe on another port is not traffic');

  await exhaustConnections();
  assert.deepEqual(await cycle(), ['dropped'], 'exhausted worker_connections are a drop');
  assert.deepEqual(await cycle(), ['dropped recovered']);

  await docker('stop', container);
  assert.deepEqual(await cycle(), ['down']);

  await docker('start', container);
  await waitForStatus();
  assert.deepEqual(await cycle(), ['down recovered', 'restart']);
  console.log('integration passed');
} finally {
  await rm(dir, { recursive: true, force: true });
}
