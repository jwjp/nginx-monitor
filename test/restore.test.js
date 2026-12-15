import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { RESTORE_MAX_AGE_MS, restoreState } from '../src/restore.js';

const STATUS = 'http://127.0.0.1/nginx_status';
const NOW = Date.parse('2026-11-12T01:00:00.000Z');
const MINUTE = 60_000;

function config(overrides = {}) {
  return loadConfig({ SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T/B/X', ...overrides });
}

function snapshot(minutesAgo, record, extra = {}) {
  return {
    timestamp: new Date(NOW - minutesAgo * MINUTE).toISOString(),
    statuses: [{ url: STATUS, ...record }],
    masterPid: null,
    open: [],
    ...extra,
  };
}

const GOOD = { state: 'ok', active: 1, accepts: 9, handled: 9, requests: 9, reading: 0, writing: 1, waiting: 0 };

test('restores the newest good baseline and counts the failed cycles after it', () => {
  const state = restoreState([
    snapshot(1, { state: 'down' }),
    snapshot(2, GOOD, { masterPid: 42 }),
    snapshot(3, { ...GOOD, accepts: 1 }),
  ], config({ NGINX_PID_FILE: '/run/nginx.pid' }), NOW);
  const url = state.urlStates.get(STATUS);
  assert.equal(url.lastGood.accepts, 9);
  assert.equal(url.lastGood.at, NOW - 2 * MINUTE);
  assert.equal(url.missedCycles, 1);
  assert.equal(state.pidState.pid, 42);
});

test('restores open conditions with their start and skips the ones now disabled', () => {
  const since = new Date(NOW - 30 * MINUTE).toISOString();
  const open = [
    { target: STATUS, kind: 'down', since },
    { target: STATUS, kind: 'active', since },
    { target: 'http://127.0.0.1/gone', kind: 'down', since },
    { target: 'http://127.0.0.1/health', kind: 'probe' },
    { target: STATUS, kind: '__proto__' },
    null,
  ];
  const state = restoreState(
    [snapshot(1, { state: 'down' }, { open })],
    config({ PROBE_URL: 'http://127.0.0.1/health?key=x' }),
    NOW,
  );
  assert.equal(state.urlStates.get(STATUS).open.down, true);
  assert.equal(state.urlStates.get(STATUS).open.active, false);
  assert.equal(state.probe.open, true);
  assert.deepEqual(state.openedAt, {
    [`${STATUS}::down`]: NOW - 30 * MINUTE,
    'http://127.0.0.1/health::probe': NOW - MINUTE,
  });
});

test('ignores old, future, and malformed snapshots', () => {
  assert.equal(restoreState([], config(), NOW), null);
  assert.equal(restoreState([null, {}, { timestamp: 'x' }], config(), NOW), null);
  assert.equal(restoreState([snapshot(RESTORE_MAX_AGE_MS / MINUTE + 1, GOOD)], config(), NOW), null);
  assert.equal(restoreState([snapshot(-5, GOOD)], config(), NOW), null);
  const broken = restoreState([snapshot(1, { ...GOOD, accepts: 'many' })], config(), NOW);
  assert.equal(broken.urlStates.get(STATUS).lastGood, null);
});
