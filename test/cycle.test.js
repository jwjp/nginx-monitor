import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import {
  STUCK_CYCLE_MS,
  createContext,
  isHealthy,
  runCycle,
} from '../nginx-monitor.js';
import { restoreState } from '../src/restore.js';
import { loadQueue, saveQueue } from '../src/slack.js';
import { summarize } from '../src/summary.js';

function page(active, accepts, handled, requests) {
  return `Active connections: ${active}
server accepts handled requests
 ${accepts} ${handled} ${requests}
Reading: 0 Writing: 1 Waiting: 0
`;
}

function listen(handler) {
  const server = http.createServer(handler);
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        close() {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

test('a cycle records history and sends slack without calling hooks.slack.com', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nginx-monitor-cycle-'));
  let body = page(1, 10, 10, 10);
  let probeStatus = 500;
  const stub = await listen((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(body);
  });
  const probe = await listen((req, res) => {
    res.writeHead(probeStatus);
    res.end('no body stored');
  });
  const slack = [];
  const webhook = 'https://hooks.slack.com/services/T/B/X';
  const pidFile = path.join(dir, 'nginx.pid');
  const historyFile = path.join(dir, 'status-history.json');
  await writeFile(pidFile, '42\n');

  const config = loadConfig({
    SLACK_WEBHOOK_URL: webhook,
    STATUS_URL: `http://127.0.0.1:${stub.port}/nginx_status`,
    PROBE_URL: `http://127.0.0.1:${probe.port}/health`,
    NGINX_TEST_ENABLED: 'true',
    NGINX_PID_FILE: pidFile,
    STATUS_LOG_FILE: historyFile,
    WEB_ENABLED: 'false',
    THROTTLE_DURATION_MS: '900000',
  });
  let now = Date.parse('2026-11-12T00:00:00.000Z');
  const ctx = createContext(config, {
    now: () => now,
    fetchImpl: async (url, options) => {
      if (String(url).startsWith('https://hooks.slack.com/')) {
        slack.push(JSON.parse(options.body).text);
        return new Response('ok', { status: 200 });
      }
      return globalThis.fetch(url, options);
    },
    execFileImpl: async (bin, args) => {
      assert.equal(bin, 'nginx');
      assert.deepEqual(args, ['-t']);
      return { stdout: '', stderr: 'nginx: the configuration file syntax is ok' };
    },
  });

  try {
    await runCycle(ctx);
    assert.equal(slack.some((text) => text.includes(' probe\n') && text.includes('500 ')), true);
    assert.equal(slack.some((text) => text.includes(' dropped\n')), false);
    assert.equal(slack.every((text) => !text.includes(webhook)), true);

    body = page(4, 14, 11, 20);
    now += 60_000;
    await runCycle(ctx);
    assert.equal(slack.some((text) => text.includes(' dropped\n') && text.includes('dropped 3 connections')), true);

    body = '<html>not status</html>';
    now += 60_000;
    await runCycle(ctx);
    assert.equal(slack.some((text) => text.includes(' bad_status_page\n')), true);

    const history = JSON.parse(await readFile(historyFile, 'utf8'));
    const serialized = JSON.stringify(history);
    assert.equal(serialized.includes(webhook), false);
    assert.equal(serialized.includes('syntax is ok'), false);
    assert.equal(serialized.includes('no body stored'), false);
    assert.equal(history[0].statuses[0].state, 'bad_status_page');
    assert.equal(history[0].probe.ok, false);
    assert.equal(history[0].probe.status, 500);
    assert.equal(history[0].configTestOk, true);
    assert.equal(history[0].pidCheckOk, true);
    assert.equal(history[0].masterPid, 42);
    assert.equal(history[0].skippedCycles, 0);
    assert.equal(history[0].undelivered, 0);
    assert.deepEqual(history[0].open, [
      { target: `http://127.0.0.1:${stub.port}/nginx_status`, kind: 'bad_status_page', since: '2026-11-12T00:02:00.000Z' },
      { target: `http://127.0.0.1:${stub.port}/nginx_status`, kind: 'dropped', since: '2026-11-12T00:01:00.000Z' },
      { target: `http://127.0.0.1:${probe.port}/health`, kind: 'probe', since: '2026-11-12T00:00:00.000Z' },
    ]);
    assert.equal(JSON.stringify(history[0].open).includes('syntax'), false);
    assert.equal(history.length, 3);
  } finally {
    await stub.close();
    await probe.close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function withStatus(options, run) {
  if (typeof options === 'function') {
    run = options;
    options = {};
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'nginx-monitor-retry-'));
  let body = page(1, 10, 10, 10);
  let statusCode = 200;
  const stub = await listen((req, res) => {
    res.writeHead(statusCode, { 'Content-Type': 'text/plain' });
    res.end(body);
  });
  const slack = [];
  let failSlack = false;
  const historyFile = path.join(dir, 'status-history.json');
  const pidFile = path.join(dir, 'nginx.pid');
  const statusUrl = `http://127.0.0.1:${stub.port}/nginx_status`;
  if (options.pid) await writeFile(pidFile, '42\n');
  const env = {
    ...options.env,
    SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T/B/X',
    STATUS_URL: statusUrl,
    STATUS_LOG_FILE: historyFile,
    WEB_ENABLED: 'false',
    RECOVER_AFTER_SAMPLES: String(options.recoverAfter ?? 1),
    ACTIVE_CONNECTIONS_THRESHOLD: String(options.activeThreshold ?? 0),
    ALERT_AFTER_SAMPLES: String(options.alertAfter ?? 1),
  };
  if (options.pid) env.NGINX_PID_FILE = pidFile;
  let now = Date.parse('2026-11-12T00:00:00.000Z');
  const ctx = createContext(loadConfig(env), {
    now: () => now,
    fetchImpl: async (url, options) => {
      if (String(url).startsWith('https://hooks.slack.com/')) {
        if (failSlack) throw new Error('slack down');
        slack.push(JSON.parse(options.body).text);
        return new Response('ok', { status: 200 });
      }
      return globalThis.fetch(url, options);
    },
  });
  try {
    await run({
      ctx,
      slack,
      statusUrl,
      historyFile,
      pidFile,
      setBody(next) { body = next; },
      setStatus(next) { statusCode = next; },
      setFailSlack(value) { failSlack = value; },
      advance(ms = 60_000) { now += ms; },
    });
  } finally {
    await stub.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('a fresh context drains a persisted incident before recovery', async () => {
  await withStatus({ env: { PERSIST_SLACK_QUEUE: 'true' } }, async ({
    ctx, setStatus, setFailSlack, slack, advance, historyFile,
  }) => {
    setStatus(503);
    setFailSlack(true);
    await runCycle(ctx);
    const file = historyFile + '.queue';
    assert.equal((await readFile(file, 'utf8')).includes('hooks.slack.com'), false);
    advance();
    const fresh = createContext(ctx.config, {
      now: ctx.now, fetchImpl: ctx.fetchImpl,
      ...restoreState(JSON.parse(await readFile(historyFile)), ctx.config, ctx.now()),
      undelivered: await loadQueue(file, ctx.config),
    });
    setStatus(200);
    setFailSlack(false);
    await runCycle(fresh);
    assert.match(slack[0], /HTTP 503.*\ndelivered late/);
    assert.match(slack[1], /down recovered/);
    assert.deepEqual(await loadQueue(file, ctx.config), {});
    await saveQueue(file, { test: { target: 'nginx', kind: 'config_test', reason: 'secret stderr', at: ctx.now() } });
    assert.doesNotMatch(await readFile(file, 'utf8'), /secret/);
  });
});

test('maintenance pauses deliveries while history and heartbeat continue', async () => {
  const env = { MAINTENANCE_WINDOW: '23:55-00:01', HEARTBEAT_URL: 'https://example.org/secret' };
  await withStatus({ env }, async ({ ctx, slack, historyFile, setStatus, advance }) => {
    const fetch = ctx.fetchImpl;
    const calls = [];
    ctx.fetchImpl = (url, options) => {
      if (url !== env.HEARTBEAT_URL) return fetch(url, options);
      calls.push(options);
      return new Response(null, { status: 302 });
    };
    setStatus(503);
    ctx.summaryDue = true;
    await runCycle(ctx);
    assert.equal(slack.length, 0);
    const history = await readFile(historyFile, 'utf8');
    assert.equal(JSON.parse(history)[0].maintenance, true);
    assert.doesNotMatch(history, /secret/);
    advance();
    await runCycle(ctx);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].redirect, 'manual');
    assert.match(slack[0], /HTTP 503/);
    assert.match(slack[1], /summary/);
    ctx.historyFs = { readFile: async () => { throw new Error('disk failed'); } };
    await assert.rejects(runCycle(ctx), /disk failed/);
    assert.equal(calls.length, 2);
  });
});

test('virtual hosts have independent incidents, history, summaries and recovery', async () => {
  let failed = true;
  const server = await listen((req, res) => {
    res.writeHead(failed && req.headers.host === 'b.test' ? 500 : 200);
    res.end();
  });
  const url = `http://127.0.0.1:${server.port}/health`;
  const env = { PROBE_URL: url, PROBE_URLS: url + '?secret=1', PROBE_HOSTS: 'a.test,b.test' };
  try {
    await withStatus({ env }, async ({ ctx, historyFile, slack, advance }) => {
      await runCycle(ctx);
      const history = JSON.parse(await readFile(historyFile));
      assert.deepEqual(history[0].probes.map((probe) => probe.ok), [true, false]);
      assert.equal(history[0].probe.ok, true);
      assert.equal(slack.length, 1);
      assert.doesNotMatch(JSON.stringify([history, slack]), /secret/);
      assert.match(summarize(history, ctx.now()), /as b.test: 0\/1 ok/);
      Object.assign(ctx, restoreState(history, ctx.config, ctx.now()));
      failed = false;
      advance();
      await runCycle(ctx);
      assert.match(slack[1], /as b.test probe recovered/);
    });
  } finally {
    await server.close();
  }
});

test('a skipped cycle is reported by the next completed cycle and then recovers', async () => {
  await withStatus(async ({ ctx, slack, historyFile, advance }) => {
    await runCycle(ctx);
    ctx.running = true;
    await runCycle(ctx);
    await runCycle(ctx);
    ctx.running = false;
    slack.length = 0;
    advance();
    await runCycle(ctx);
    assert.equal(slack.some((text) => text.includes(' lag\n') && text.includes('skipped 2')), true);
    const history = JSON.parse(await readFile(historyFile, 'utf8'));
    assert.equal(history[0].skippedCycles, 2);
    assert.equal(history[0].open.some((item) => item.kind === 'lag' && item.target === 'nginx-monitor'), true);

    slack.length = 0;
    advance();
    await runCycle(ctx);
    assert.equal(slack.some((text) => text.includes('lag recovered')), true);
    const recovered = JSON.parse(await readFile(historyFile, 'utf8'));
    assert.equal(recovered[0].skippedCycles, 0);
    assert.equal(recovered[0].open.some((item) => item.kind === 'lag'), false);
  });
});

test('a failed restart post is retried without rolling the baseline back', async () => {
  await withStatus(async ({ ctx, slack, statusUrl, historyFile, setBody, setFailSlack, advance }) => {
    setBody(page(1, 100, 100, 100));
    await runCycle(ctx);

    setFailSlack(true);
    setBody(page(1, 5, 5, 5));
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 0);
    assert.equal(ctx.urlStates.get(statusUrl).lastGood.accepts, 5);
    assert.equal(Object.values(ctx.undelivered)[0].reason, 'counters moved backward');
    const failed = JSON.parse(await readFile(historyFile, 'utf8'));
    assert.equal(failed[0].statuses[0].restart, true);
    assert.equal(failed[0].statuses[0].accepts, 5);

    setFailSlack(false);
    setBody(page(1, 8, 8, 12));
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 1);
    assert.match(slack[0], / restart\n/);
    assert.match(slack[0], /counters moved backward/);
    assert.match(slack[0], /\n2026-11-12T00:01:00\.000Z\n/);
    assert.match(slack[0], /delivered late at 2026-11-12T00:02:00\.000Z/);
    assert.equal(ctx.urlStates.get(statusUrl).lastGood.accepts, 8);
    assert.deepEqual(ctx.undelivered, {});
    const retried = JSON.parse(await readFile(historyFile, 'utf8'));
    assert.equal(retried[0].statuses[0].restart, false);
    assert.equal(retried[0].statuses[0].deltas.dropped, 0);
  });
});

test('a second restart does not replace a queued restart', async () => {
  await withStatus(async ({ ctx, slack, statusUrl, setBody, setFailSlack, advance }) => {
    setBody(page(1, 100, 100, 100));
    await runCycle(ctx);

    setFailSlack(true);
    setBody(page(1, 5, 5, 5));
    advance();
    await runCycle(ctx);

    setFailSlack(false);
    setBody(page(1, 1, 1, 1));
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 2);
    assert.match(slack[0], /\n2026-11-12T00:01:00\.000Z\n/);
    assert.match(slack[0], /delivered late at 2026-11-12T00:02:00\.000Z/);
    assert.match(slack[1], /\n2026-11-12T00:02:00\.000Z\ncounters moved backward$/);
    assert.equal(ctx.urlStates.get(statusUrl).lastGood.accepts, 1);
    assert.deepEqual(ctx.undelivered, {});
  });
});

test('a failed dropped post is delivered before its recovery', async () => {
  await withStatus(async ({ ctx, slack, statusUrl, setBody, setFailSlack, advance }) => {
    setBody(page(1, 10, 10, 10));
    await runCycle(ctx);

    setFailSlack(true);
    setBody(page(1, 13, 10, 20));
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 0);
    assert.equal(ctx.urlStates.get(statusUrl).open.dropped, true);
    assert.equal(ctx.urlStates.get(statusUrl).lastGood.accepts, 13);

    setBody(page(1, 14, 14, 21));
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 0);
    assert.equal(ctx.urlStates.get(statusUrl).open.dropped, true);
    assert.equal(ctx.urlStates.get(statusUrl).lastGood.accepts, 14);
    assert.equal(ctx.undelivered[`${statusUrl}::dropped`].reason, 'dropped 3 connections');

    setFailSlack(false);
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 2);
    assert.match(slack[0], / dropped\n/);
    assert.match(slack[0], /dropped 3 connections/);
    assert.match(slack[1], /dropped recovered/);
    assert.match(slack[1], /dropped connections fell below 1/);
    assert.equal(ctx.urlStates.get(statusUrl).open.dropped, false);
    assert.deepEqual(ctx.undelivered, {});
  });
});

test('a failed pid restart post keeps the new pid and retries the original reason', async () => {
  await withStatus({ pid: true }, async ({ ctx, slack, pidFile, setBody, setFailSlack, advance }) => {
    setBody(page(1, 10, 10, 10));
    await runCycle(ctx);
    assert.equal(ctx.pidState.pid, 42);
    assert.equal(slack.length, 0);

    setFailSlack(true);
    await writeFile(pidFile, '99\n');
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 0);
    assert.equal(ctx.pidState.pid, 99);
    assert.match(Object.values(ctx.undelivered)[0].reason, /from 42 to 99/);

    setFailSlack(false);
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 1);
    assert.match(slack[0], / restart\n/);
    assert.match(slack[0], /master pid changed from 42 to 99/);
    assert.equal(ctx.pidState.pid, 99);
    assert.deepEqual(ctx.undelivered, {});
  });
});

test('a failed recovery post does not throttle the next incident', async () => {
  await withStatus(async ({ ctx, slack, statusUrl, setStatus, setFailSlack, advance }) => {
    setStatus(503);
    await runCycle(ctx);
    assert.equal(slack.length, 1);

    setStatus(200);
    setFailSlack(true);
    advance();
    await runCycle(ctx);
    assert.equal(ctx.sent[`${statusUrl}::down`], undefined);

    setFailSlack(false);
    setStatus(503);
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 2);
    assert.match(slack[1], / down\n/);
  });
});

test('a late incident after its condition closed does not throttle the next one', async () => {
  await withStatus(async ({ ctx, slack, statusUrl, setBody, setStatus, setFailSlack, advance }) => {
    await runCycle(ctx);

    setFailSlack(true);
    setStatus(503);
    advance();
    await runCycle(ctx);

    setStatus(200);
    setBody('<html>not stub_status</html>');
    advance();
    await runCycle(ctx);

    setFailSlack(false);
    advance();
    await runCycle(ctx);
    assert.match(slack[0], / down\n/);
    assert.match(slack[0], /delivered late at/);
    assert.equal(ctx.sent[`${statusUrl}::down`], undefined);

    setStatus(503);
    advance();
    await runCycle(ctx);
    assert.match(slack.at(-1), / down\n2026-11-12T00:04:00\.000Z\n/);
  });
});

test('one failed post defers the rest of the cycle instead of retrying each one', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nginx-monitor-breaker-'));
  const config = loadConfig({
    SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T/B/X',
    STATUS_URL: 'http://127.0.0.1:9/a',
    STATUS_URLS: 'http://127.0.0.1:9/b,http://127.0.0.1:9/c',
    STATUS_LOG_FILE: path.join(dir, 'status-history.json'),
    WEB_ENABLED: 'false',
  });
  let attempts = 0;
  let failSlack = true;
  const slack = [];
  let now = Date.parse('2026-11-12T00:00:00.000Z');
  const ctx = createContext(config, {
    now: () => now,
    fetchImpl: async (url, options) => {
      if (String(url).startsWith('https://hooks.slack.com/')) {
        attempts += 1;
        if (failSlack) throw new Error('slack down');
        slack.push(JSON.parse(options.body).text);
        return new Response('ok', { status: 200 });
      }
      throw new Error('connection refused');
    },
  });
  try {
    await runCycle(ctx);
    assert.equal(attempts, 1);
    assert.equal(Object.keys(ctx.undelivered).length, 3);

    failSlack = false;
    now += 60_000;
    await runCycle(ctx);
    assert.equal(slack.length, 3);
    assert.deepEqual(ctx.undelivered, {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a gauge that flaps around its threshold posts once, then one recovery', async () => {
  await withStatus({ recoverAfter: 3, activeThreshold: 10 }, async ({ ctx, slack, setBody, advance }) => {
    let accepts = 10;
    const sampleWith = (active) => {
      accepts += 1;
      setBody(page(active, accepts, accepts, accepts));
    };
    for (const active of [12, 5, 12, 5, 12, 5]) {
      sampleWith(active);
      await runCycle(ctx);
      advance();
    }
    assert.equal(slack.length, 1);
    assert.match(slack[0], / active\n/);

    for (let i = 0; i < 3; i += 1) {
      sampleWith(5);
      await runCycle(ctx);
      advance();
    }
    assert.equal(slack.length, 2);
    assert.match(slack[1], /active recovered/);
  });
});

test('a restart that also changes the master pid posts once', async () => {
  await withStatus({ pid: true }, async ({ ctx, slack, pidFile, setBody, advance }) => {
    setBody(page(1, 100, 100, 100));
    await runCycle(ctx);

    setBody(page(1, 1, 1, 1));
    await writeFile(pidFile, '43\n');
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 1);
    assert.match(slack[0], / restart\n/);
    assert.match(slack[0], /counters moved backward; master pid changed from 42 to 43/);
  });
});

test('one failed fetch does not alert when two samples must confirm it', async () => {
  await withStatus({ alertAfter: 2 }, async ({ ctx, slack, setStatus, advance }) => {
    for (const status of [200, 503, 200, 503]) {
      setStatus(status);
      await runCycle(ctx);
      advance();
    }
    assert.deepEqual(slack, []);
    await runCycle(ctx);
    assert.equal(slack.length, 1);
    assert.match(slack[0], / down\n.*\nstub_status unreachable: HTTP 503$/);
  });
});

test('a recovery says how long the condition was open', async () => {
  await withStatus(async ({ ctx, slack, setStatus, advance }) => {
    setStatus(503);
    await runCycle(ctx);
    advance(12 * 60_000);
    setStatus(200);
    await runCycle(ctx);
    assert.match(slack[1], /down recovered\n.*\nstub_status is reachable \(open for 12m\)$/);
    assert.deepEqual(ctx.openedAt, {});
  });
});

test('a restarted monitor still reports the recovery and an NGINX restart', async () => {
  await withStatus(async ({ ctx, slack, historyFile, setBody, setStatus, advance }) => {
    const relaunch = async () => {
      const history = JSON.parse(await readFile(historyFile, 'utf8'));
      const next = createContext(ctx.config, { now: ctx.now, fetchImpl: ctx.fetchImpl });
      return Object.assign(next, restoreState(history, ctx.config, ctx.now()));
    };
    setBody(page(1, 100, 100, 100));
    await runCycle(ctx);
    advance();
    setStatus(503);
    await runCycle(ctx);
    assert.equal(slack.length, 1);

    advance();
    setStatus(200);
    setBody(page(1, 5, 5, 5));
    await runCycle(await relaunch());
    assert.equal(slack.length, 3);
    assert.match(slack[1], /down recovered[^]*open for 1m/);
    assert.match(slack[2], / restart\n/);
  });
});

test('health fails for a stuck cycle and for a cycle that threw', async () => {
  await withStatus(async ({ ctx, advance }) => {
    assert.equal(isHealthy(ctx), true);
    let release;
    ctx.config.nginxPidFile = 'x';
    ctx.readFileImpl = () => new Promise((resolve) => { release = () => resolve('1'); });
    const running = runCycle(ctx);
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(isHealthy(ctx), true);
    advance(STUCK_CYCLE_MS + 1);
    assert.equal(isHealthy(ctx), false);
    release();
    await running;
    assert.equal(isHealthy(ctx), true);

    ctx.config.nginxPidFile = null;
    ctx.config.statusLogFile = path.join(ctx.config.statusLogFile, 'missing', 'h.json');
    await assert.rejects(runCycle(ctx));
    assert.equal(isHealthy(ctx), false);
  });
});

test('malformed summary entries do not block a current incident', async () => {
  await withStatus(async ({ ctx, historyFile, setStatus, slack }) => {
    await writeFile(historyFile, JSON.stringify([{ timestamp: new Date(ctx.now()).toISOString(), statuses: [null] }]));
    ctx.summaryDue = true;
    setStatus(503);
    await runCycle(ctx);
    assert.equal(slack.length, 2);
    assert.match(slack[0], /HTTP 503/);
    assert.match(slack[1], /nginx-monitor summary/);
  });
});

test('a due summary is sent once by the next cycle and retried when Slack fails', async () => {
  await withStatus(async ({ ctx, slack, setFailSlack, advance }) => {
    await runCycle(ctx);
    advance();
    ctx.summaryDue = true;
    setFailSlack(true);
    await runCycle(ctx);
    assert.equal(ctx.summaryDue, false);
    assert.equal(slack.length, 0);
    setFailSlack(false);
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 1);
    assert.match(slack[0], /nginx-monitor summary\n/);
    assert.match(slack[0], /last 24h: 1 cycles\n.*1\/1 samples ok/);
    assert.match(slack[0], /delivered late at/);
    advance();
    await runCycle(ctx);
    assert.equal(slack.length, 1);
  });
});
