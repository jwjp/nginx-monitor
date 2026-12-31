import assert from 'node:assert/strict';
import test from 'node:test';
import { SUMMARY_WINDOW_MS, summarize } from '../src/summary.js';

const URL = 'http://127.0.0.1/nginx_status';
const NOW = Date.parse('2026-11-12T09:00:00.000Z');

function snapshot(ago, record, extra = {}) {
  return { timestamp: new Date(NOW - ago).toISOString(), statuses: [{ url: URL, ...record }], open: [], ...extra };
}

test('totals the last day from the history file', () => {
  const text = summarize([
    snapshot(0, { state: 'down' }, { open: [{ target: URL, kind: 'down' }], skippedCycles: 2, probe: { ok: false, durationMs: null } }),
    snapshot(60_000, { state: 'ok', active: 9, restart: true, deltas: null }, { probe: { ok: true, durationMs: 80 } }),
    snapshot(120_000, { state: 'ok', active: 12, restart: false, deltas: { requests: 50, dropped: 3 } }),
    snapshot(SUMMARY_WINDOW_MS + 1, { state: 'ok', active: 999, deltas: { requests: 999, dropped: 0 } }),
  ], NOW);
  assert.deepEqual(text.split('\n'), [
    'last 24h: 3 cycles',
    `${URL}: 2/3 samples ok, down 1, bad_status_page 0, peak active 12, requests 50, dropped 3, restarts 1`,
    'probe: 1/2 ok, p95 80 ms, slowest 80 ms',
    'skipped cycles: 2',
    `open: down ${URL}`,
  ]);
});

test('uses measured header times for nearest-rank p95 and reports peak backlog', () => {
  const history = Array.from({ length: 20 }, (_, i) => snapshot(i * 1000, { state: 'ok' }, {
    probe: { ok: true, durationMs: 20 - i },
    undelivered: i % 4,
  }));
  history.push(snapshot(21000, { state: 'bad_status_page' }, {
    probe: { ok: false, durationMs: null }, configTestOk: false, pidCheckOk: false,
  }));
  const text = summarize(history, NOW);
  assert.match(text, /down 0, bad_status_page 1/);
  assert.match(text, /probe: 20\/21 ok, p95 19 ms, slowest 20 ms/);
  assert.match(text, /nginx -t failures: 1\npid file failures: 1\npeak queued Slack messages: 3\n/);
});

test('ignores malformed entries and avoids fictitious latency or negative drops', () => {
  const text = summarize([
    snapshot(0, {}, { statuses: {} }),
    snapshot(1, {}, {
      statuses: [null, {}, { url: URL, state: 'ok', deltas: { dropped: -1, requests: 'invalid' } }],
      open: [null], probe: { ok: false, durationMs: null },
    }),
  ], NOW);
  assert.match(text, /1\/1 samples ok, peak active 0, requests 0, dropped 0/);
  assert.match(text, /probe: 0\/1 ok, no response times\nopen: none/);
});

test('still reports when the history file has nothing to say', () => {
  assert.equal(summarize([], NOW), 'last 24h: no samples in the history file');
  assert.equal(summarize(null, NOW), 'last 24h: no samples in the history file');
});
