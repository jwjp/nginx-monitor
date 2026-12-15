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
    `${URL}: 2/3 samples ok, peak active 12, requests 50, dropped 3, restarts 1`,
    'probe: 1/2 ok, slowest 80 ms',
    'skipped cycles: 2',
    `open: down ${URL}`,
  ]);
});

test('still reports when the history file has nothing to say', () => {
  assert.equal(summarize([], NOW), 'last 24h: no samples in the history file');
  assert.equal(summarize(null, NOW), 'last 24h: no samples in the history file');
});
