import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { readSnapshots, writeHistory } from '../src/history.js';
import { addDaily, reportServices, hourlyRates } from '../src/summary.js';
import { changeMute, readMute, diagnostics, resourceEvents } from '../src/operations.js';
import { createContext, reloadConfig, runCycle } from '../nginx-monitor.js';

const env = { SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/mock' };
const day = 86400000;
async function temp(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'nginx-reliability-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'history');
}

test('custom probes isolate settings and apply remote, host and status validation', async (t) => {
  const file = await temp(t);
  const config = loadConfig({ ...env, PROBE_CONFIG_FILE: 'examples/probes.json' });
  const [api, admin] = config.probes;
  assert.equal(api.slowMs, 500);
  assert.equal(admin.slowMs, 1500);
  assert.equal(api.expectedBody, 'healthy');
  assert.equal(admin.expectedBody, '');
  assert.equal(admin.ranges.length, 2);
  assert.equal(config.ownRequestsByUrl[config.statusUrls[0]], 3);
  for (const item of [{ url: 'https://example.org' }, { host: 'bad host' }, { typo: 2 },
    { slowMs: -1 }, { expectedStatus: 'abc' }, { url: 'http://secret@localhost/' }]) {
    await writeFile(file, JSON.stringify({ probes: [{ url: 'http://localhost', ...item }] }));
    assert.throws(() => loadConfig({ ...env, PROBE_CONFIG_FILE: file }), { name: 'ConfigError' });
  }
});

test('manual mute survives restarts, auto expires, resumes with a summary and hides the reason', async (t) => {
  const file = await temp(t);
  let now = Date.now();
  const config = loadConfig({ ...env, STATUS_LOG_FILE: file });
  const messages = [];
  const context = () => createContext(config, {
    now: () => now, fetchImpl: async (url, options) => {
      if (url === env.SLACK_WEBHOOK_URL) {
        messages.push(options.body);
        return new Response('ok');
      }
      return new Response(null, { status: 503 });
    },
  });
  await changeMute(file, '--mute', ['--duration', '2m', '--reason', 'private'], now);
  await runCycle(context());
  const ctx = context();
  now += 60000;
  await runCycle(ctx);
  assert.equal(messages.length, 0);
  now += 60000;
  assert.equal(await readMute(file, now), null);
  await runCycle(ctx);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /Notifications resumed/);
  assert.doesNotMatch(messages.join('') + await readFile(file, 'utf8'), /private/);
  await assert.rejects(changeMute(file, '--mute', ['--duration', '999d'], now));
  await changeMute(file, '--unmute', [], now);
  assert.equal(await readMute(file, now), null);
});

test('legacy snapshots remain readable and a newer schema is never overwritten', async (t) => {
  const file = await temp(t);
  await writeFile(file, '[{}]');
  assert.deepEqual(await readSnapshots(file), [{}]);
  const future = '[{"schemaVersion":2}]';
  await writeFile(file, future);
  await assert.rejects(writeHistory(file, {}, 2), { code: 'ESCHEMA' });
  assert.equal(await readFile(file, 'utf8'), future);
});

test('time windows split midnight and exclude maintenance, unknown intervals and reversed clocks', () => {
  const start = Date.UTC(2026, 10, 3);
  let days = [];
  for (const [minute, ok, maintenance] of [[-1, true], [0, false], [1, true, true], [2, true],
    [12, true], [11, false], [13, true]]) {
    days = addDaily(days, { timestamp: new Date(start + minute * 60000).toISOString(), maintenance,
      statuses: [{ state: 'ok' }], probes: [{ target: 'api', ok }] });
  }
  const [all, api] = reportServices(days, 1, start + 13 * 60000, { slo: 99, probes: [{ target: 'api', slo: 90 }] });
  assert.equal(all.downSeconds, 60);
  assert.equal(api.observedSeconds, 120);
  assert.equal(api.maintenanceSeconds, 60);
  assert.equal(api.unknownSeconds, 600);
  assert.equal(api.remainingBudgetSeconds, -48);
  assert.equal(api.confidence, 'partial');
  assert.equal(days[1].intervals[0].up, 60000);
});

test('same-hour reference excludes weekends on weekdays', () => {
  const now = Date.UTC(2026, 10, 9);
  const rows = Array.from({ length: 7 }, (_, i) => ({
    date: new Date(now - (i + 1) * day).toISOString().slice(0, 10),
    hours: [{ hour: 0, url: 'a', requests: i < 2 ? 1000 : 10, seconds: 1 }],
  }));
  assert.equal(hourlyRates(rows, now, ['a']).a, 10);
});

test('reload keeps last valid settings and suggested actions use the configured runbook', () => {
  const config = loadConfig({ ...env, MONITOR_RSS_MB: '1', ALERT_HINTS: 'true',
    RUNBOOK_PROBE_URL: 'https://example.org/api' });
  const ctx = createContext(config);
  assert.throws(() => reloadConfig(ctx, { ...env, REQUEST_RATE_MAX: '-1' }));
  assert.equal(ctx.config, config);
  const event = { kind: 'probe', reason: '502 service' };
  diagnostics(event, config, [{ state: 'ok' }]);
  assert.match(event.reason, /Possible upstream/);
  assert.match(event.reason, /example.org\/api/);
  const events = [];
  resourceEvents(ctx, events, false);
  ctx.delay.disable();
  assert.equal(events[0].kind, 'rss');
  assert.throws(() => loadConfig({ ...env, RUNBOOK_URL: 'https://example.org/?secret=x' }));
});

test('a failure needs consecutive samples and elapsed time after a backward clock step', async (t) => {
  const file = await temp(t);
  let now = 60000;
  let calls = 0;
  const config = loadConfig({ ...env, STATUS_LOG_FILE: file, ALERT_AFTER_SECONDS: '60', ALERT_AFTER_SAMPLES: '2' });
  const ctx = createContext(config, {
    now: () => now, fetchImpl: async (url) => {
      if (url === env.SLACK_WEBHOOK_URL) calls++;
      return new Response('', { status: url === env.SLACK_WEBHOOK_URL ? 200 : 503 });
    },
  });
  for (now of [60000, 30000, 80000]) await runCycle(ctx);
  assert.equal(calls, 0);
  now = 90000;
  await runCycle(ctx);
  assert.equal(calls, 1);
});
