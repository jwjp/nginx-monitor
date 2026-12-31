import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createContext, runCycle } from '../nginx-monitor.js';
import { loadConfig } from '../src/config.js';

const dir = await mkdtemp(path.join(tmpdir(), 'watchdog-'));
const file = path.join(dir, 'history');
const cycles = Number(process.env.SOAK_CYCLES || 2000);
const sleep = Number(process.env.SOAK_DELAY_MS || 0);
let i = 0;
let posts = 0;
const server = http.createServer((req, res) => {
  if (i % 100 === 1) return req.socket.destroy();
  if (i % 100 === 2) res.statusCode = 503;
  res.end('Active connections: 1\nserver accepts handled requests\n 1 1 ' + i + '\nReading: 0 Writing: 1 Waiting: 0\n');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
try {
  const url = 'http://127.0.0.1:' + server.address().port;
  const config = loadConfig({
    SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/mock', STATUS_URL: url,
    STATUS_LOG_FILE: file, MAX_HISTORY: '60', DAILY_REPORTS: 'true', PROBE_URL: url,
    PERSIST_SLACK_QUEUE: 'true',
  });
  const start = Date.now();
  const ctx = createContext(config, {
    now: () => start + 60000 * i,
    fetchImpl: (target, options) => {
      if (target === config.slackWebhookUrl) {
        posts++;
        return new Response('', { status: i % 100 === 1 ? 503 : 200 });
      }
      assert.equal(new URL(target).origin, url);
      return fetch(target, options);
    },
  });
  let baseline;
  for (; i < cycles; i++) {
    await runCycle(ctx);
    if (i % 250 === 249) {
      global.gc?.();
      const heap = process.memoryUsage().heapUsed;
      const sockets = process.getActiveResourcesInfo().filter((k) => k === 'TCPSocketWrap').length;
      baseline ??= heap;
      assert.ok(heap < baseline + 48 * 1024 * 1024);
      assert.ok(sockets < 20);
      console.log(JSON.stringify({ cycles: i + 1, heap, sockets, posts }));
    }
    if (sleep) await new Promise((done) => setTimeout(done, sleep));
  }
  assert.equal(JSON.parse(await readFile(file)).length, Math.min(cycles, 60));
  assert.ok(posts > 0);
  assert.equal(Object.keys(ctx.undelivered).length, 0);
} finally {
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
}
