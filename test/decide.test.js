import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decideCert,
  decideLag,
  decidePid,
  decideProbe,
  decideSlow,
  decideUrl,
  formatDuration,
  initialCondition,
  initialPidState,
  initialUrlState,
  mergeRestarts,
} from '../src/decide.js';

const URL = 'http://127.0.0.1/nginx_status';

function config(overrides = {}) {
  return {
    droppedConnectionsMin: 1,
    activeConnectionsThreshold: 0,
    waitingConnectionsThreshold: 0,
    requestStallEnabled: false,
    requestStallWindows: 5,
    ownRequestsByUrl: { [URL]: 0 },
    alertAfterSamples: 1,
    recoverAfterSamples: 1,
    ...overrides,
  };
}

function sample(overrides = {}) {
  return {
    active: 1,
    accepts: 100,
    handled: 100,
    requests: 100,
    reading: 0,
    writing: 1,
    waiting: 0,
    ...overrides,
  };
}

function kinds(events) {
  return events.filter((event) => !event.release).map((event) => event.kind);
}

test('relative rates warm up, hold the median through anomalies and reset on restart', () => {
  const cfg = config({ anomalyFactor: 3, anomalyMin: 1, alertAfterSamples: 2 });
  let state = initialUrlState();
  let requests = 0;
  let at = 0;
  function step(rate) {
    requests += rate;
    at += 1000;
    const result = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests }) }, cfg, at);
    state = result.state;
    return result.events.filter((event) => !event.release);
  }
  for (let i = 0; i < 16; i++) assert.deepEqual(step(30), []);
  assert.deepEqual(step(90), []);
  assert.equal(step(90)[0].kind, 'rate_anomaly');
  for (let i = 0; i < 16; i++) assert.equal(step(90)[0].kind, 'rate_anomaly');
  assert.equal(step(30)[0].recovery, true);
  assert.deepEqual(step(10), []);
  assert.equal(step(10)[0].kind, 'rate_anomaly');
  assert.equal(step(-requests)[0].kind, 'restart');
  assert.equal(state.rates.length, 0);
  assert.deepEqual(step(1000), []);
});

test('a quiet interval does not alert and a dropped interval does', () => {
  let state = initialUrlState();
  let at = 0;
  ({ state } = decideUrl(state, { type: 'ok', url: URL, sample: sample() }, config(), at));
  at += 60_000;
  const quiet = decideUrl(state, {
    type: 'ok',
    url: URL,
    sample: sample({ accepts: 110, handled: 110, requests: 120 }),
  }, config(), at);
  assert.deepEqual(kinds(quiet.events), []);
  assert.equal(quiet.record.deltas.dropped, 0);
  assert.equal(quiet.record.elapsedSeconds, 60);

  at += 60_000;
  const dropped = decideUrl(quiet.state, {
    type: 'ok',
    url: URL,
    sample: sample({ accepts: 120, handled: 112, requests: 130 }),
  }, config(), at);
  assert.deepEqual(kinds(dropped.events), ['dropped']);
  assert.equal(dropped.record.deltas.dropped, 8);
});

test('a counter reset emits restart and does not emit dropped', () => {
  let state = initialUrlState();
  ({ state } = decideUrl(state, { type: 'ok', url: URL, sample: sample({ accepts: 1000, handled: 900, requests: 2000 }) }, config(), 0));
  const reset = decideUrl(state, {
    type: 'ok',
    url: URL,
    sample: sample({ accepts: 5, handled: 5, requests: 8 }),
  }, config(), 60_000);
  assert.deepEqual(kinds(reset.events), ['restart']);
  assert.equal(reset.record.restart, true);
  assert.equal(reset.record.deltas, null);
});

test('the first good sample can alert on active connections and not on dropped', () => {
  const decided = decideUrl(
    initialUrlState(),
    { type: 'ok', url: URL, sample: sample({ active: 10, accepts: 500, handled: 400 }) },
    config({ activeConnectionsThreshold: 10 }),
    0,
  );
  assert.deepEqual(kinds(decided.events), ['active']);
});

test('a zero threshold disables active and waiting alerts', () => {
  const decided = decideUrl(
    initialUrlState(),
    { type: 'ok', url: URL, sample: sample({ active: 100, waiting: 100, reading: 100, writing: 100 }) },
    config(),
    0,
  );
  assert.deepEqual(kinds(decided.events), []);
});

test('reading and writing thresholds alert on the first sample and recover below it', () => {
  const limits = config({ readingConnectionsThreshold: 4, writingConnectionsThreshold: 4 });
  const high = decideUrl(
    initialUrlState(),
    { type: 'ok', url: URL, sample: sample({ reading: 4, writing: 9 }) },
    limits,
    0,
  );
  assert.deepEqual(kinds(high.events), ['reading', 'writing']);
  const low = decideUrl(
    high.state,
    { type: 'ok', url: URL, sample: sample({ reading: 1, writing: 1, requests: 101 }) },
    limits,
    60_000,
  );
  assert.equal(low.events.some((event) => event.kind === 'reading' && event.recovery), true);
  assert.equal(low.events.some((event) => event.kind === 'writing' && event.recovery), true);
});

test('stall stays quiet before the first busy sample and when disabled', () => {
  const enabled = config({ requestStallEnabled: true, requestStallWindows: 3 });
  let state = initialUrlState();
  let at = 0;
  ({ state } = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests: 10 }) }, enabled, at));
  for (let i = 0; i < 5; i += 1) {
    at += 60_000;
    const quiet = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests: 10 }) }, enabled, at);
    state = quiet.state;
    assert.deepEqual(kinds(quiet.events), []);
  }

  at += 60_000;
  ({ state } = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests: 11 }) }, enabled, at));
  for (let i = 0; i < 2; i += 1) {
    at += 60_000;
    const early = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests: 11 }) }, enabled, at);
    state = early.state;
    assert.deepEqual(kinds(early.events), []);
  }
  at += 60_000;
  const stall = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests: 11 }) }, enabled, at);
  assert.deepEqual(kinds(stall.events), ['stall']);

  at += 60_000;
  const recovered = decideUrl(stall.state, { type: 'ok', url: URL, sample: sample({ requests: 12 }) }, enabled, at);
  assert.equal(recovered.events.some((event) => event.kind === 'stall' && event.recovery), true);

  let disabled = initialUrlState();
  let disabledAt = 0;
  ({ state: disabled } = decideUrl(disabled, { type: 'ok', url: URL, sample: sample({ requests: 1 }) }, config(), disabledAt));
  disabledAt += 60_000;
  ({ state: disabled } = decideUrl(disabled, { type: 'ok', url: URL, sample: sample({ requests: 2 }) }, config(), disabledAt));
  for (let i = 0; i < 5; i += 1) {
    disabledAt += 60_000;
    const quiet = decideUrl(disabled, { type: 'ok', url: URL, sample: sample({ requests: 2 }) }, config(), disabledAt);
    disabled = quiet.state;
    assert.equal(quiet.events.some((event) => event.kind === 'stall'), false);
  }
});

test('down and a bad page are different alerts, and the next good sample recovers', () => {
  let state = initialUrlState();
  ({ state } = decideUrl(state, { type: 'ok', url: URL, sample: sample() }, config(), 0));
  const down = decideUrl(state, { type: 'down', url: URL }, config(), 60_000);
  assert.deepEqual(kinds(down.events), ['down']);
  const bad = decideUrl(down.state, { type: 'bad_status_page', url: URL }, config(), 120_000);
  assert.equal(bad.events.some((event) => event.kind === 'down' && event.release), true);
  assert.deepEqual(kinds(bad.events), ['bad_status_page']);
  const back = decideUrl(bad.state, { type: 'ok', url: URL, sample: sample({ requests: 101 }) }, config(), 180_000);
  assert.equal(back.events.some((event) => event.kind === 'bad_status_page' && event.recovery), true);
  assert.equal(back.record.state, 'ok');
});

test('a flapping gauge stays open until enough clear samples in a row', () => {
  const held = config({ activeConnectionsThreshold: 10, recoverAfterSamples: 3 });
  let state = initialUrlState();
  let at = 0;
  let accepts = 100;
  const step = (active) => {
    at += 60_000;
    accepts += 1;
    const result = decideUrl(
      state,
      { type: 'ok', url: URL, sample: sample({ active, accepts, handled: accepts }) },
      held,
      at,
    );
    state = result.state;
    return result.events.filter((event) => event.kind === 'active');
  };

  assert.equal(step(12)[0].recovery, undefined);
  assert.deepEqual(step(5), []);
  assert.deepEqual(step(5), []);
  // A firing sample inside the hold restarts the clear count.
  assert.equal(step(12)[0].recovery, undefined);
  assert.equal(state.open.active, true);
  assert.deepEqual(step(5), []);
  assert.deepEqual(step(5), []);
  const recovered = step(5);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].recovery, true);
  assert.equal(state.open.active, false);
});

test('a reopened condition recovers on the next clear sample', () => {
  const held = config({ recoverAfterSamples: 3 });
  let { state } = decideUrl(initialUrlState(), { type: 'down', url: URL }, held, 0);
  for (let i = 1; i <= 3; i += 1) {
    ({ state } = decideUrl(state, { type: 'ok', url: URL, sample: sample() }, held, i * 60_000));
  }
  assert.equal(state.open.down, false);
  // The recovery post failed, so the cycle reopens the condition.
  state.open.down = true;
  const again = decideUrl(state, { type: 'ok', url: URL, sample: sample() }, held, 240_000);
  assert.equal(again.events.some((event) => event.kind === 'down' && event.recovery), true);
});

test('a probe recovery waits for the hold', () => {
  const cfg = config({ probeUrl: 'http://127.0.0.1/health', recoverAfterSamples: 2 });
  const failed = decideProbe(initialCondition(), { ok: false, status: 502 }, cfg);
  assert.equal(failed.state.open, true);
  const first = decideProbe(failed.state, { ok: true, status: 200 }, cfg);
  assert.equal(first.state.open, true);
  assert.deepEqual(first.events, []);
  const second = decideProbe(first.state, { ok: true, status: 200 }, cfg);
  assert.equal(second.state.open, false);
  assert.equal(second.events[0].recovery, true);
});

test('a pid change is folded into the counter restart of the same cycle', () => {
  const urlRestart = { scope: 'url', url: URL, kind: 'restart', target: URL, reason: 'counters moved backward' };
  const pidRestart = { scope: 'pid', kind: 'restart', target: 'nginx-pid', reason: 'master pid changed from 1 to 2' };
  const merged = mergeRestarts([urlRestart, pidRestart]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].reason, 'counters moved backward; master pid changed from 1 to 2');

  // Without a counter restart the pid change still posts on its own.
  const alone = mergeRestarts([{ ...pidRestart }]);
  assert.equal(alone.length, 1);
  assert.equal(alone[0].target, 'nginx-pid');
});

test('a missing pid file alerts once until it is readable, and a new pid is a restart', () => {
  const missing = decidePid(initialPidState(), { ok: false, reason: 'pid file cannot be read: EACCES' });
  assert.equal(missing.events[0].kind, 'config_test');
  assert.equal(missing.events[0].once, true);
  assert.equal(missing.events[0].reason, 'pid file cannot be read: EACCES');
  assert.equal(missing.pidCheckOk, false);

  const stillMissing = decidePid(missing.state, { ok: false });
  assert.equal(stillMissing.events[0].once, true);

  const readable = decidePid(stillMissing.state, { ok: true, pid: 10 });
  assert.equal(readable.events.some((event) => event.recovery && event.kind === 'config_test'), true);
  assert.equal(readable.masterPid, 10);
  assert.equal(readable.events.some((event) => event.kind === 'restart'), false);

  const changed = decidePid(readable.state, { ok: true, pid: 11 });
  assert.equal(changed.events.some((event) => event.kind === 'restart'), true);
  assert.equal(changed.masterPid, 11);
});

test('stall ignores the monitor own requests and a down sample breaks the quiet run', () => {
  const enabled = config({ requestStallEnabled: true, requestStallWindows: 2, ownRequestsByUrl: { [URL]: 1 } });
  let state = initialUrlState();
  let at = 0;
  let requests = 100;
  const step = (delta) => {
    at += 60_000;
    requests += delta;
    const result = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests }) }, enabled, at);
    state = result.state;
    return kinds(result.events);
  };
  ({ state } = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests }) }, enabled, at));

  // Only the monitor's own poll: never busy, so never a stall.
  for (let i = 0; i < 4; i += 1) assert.deepEqual(step(1), []);

  assert.deepEqual(step(20), []);
  assert.deepEqual(step(1), []);
  ({ state } = decideUrl(state, { type: 'down', url: URL }, enabled, (at += 60_000)));
  // Two cycles since the last good sample: two own requests are still quiet,
  // and the down sample restarted the consecutive count.
  assert.deepEqual(step(2), ['down']);
  assert.deepEqual(step(1), ['stall']);
});

test('stall quiet budget follows the count of this URL', () => {
  const enabled = config({
    requestStallEnabled: true,
    requestStallWindows: 1,
    ownRequestsByUrl: { [URL]: 1 },
  });
  let state = initialUrlState();
  ({ state } = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests: 10 }) }, enabled, 0));
  const busy = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests: 12 }) }, enabled, 60_000);
  assert.deepEqual(kinds(busy.events), []);
  assert.equal(busy.state.seenBusySample, true);
  const stall = decideUrl(busy.state, { type: 'ok', url: URL, sample: sample({ requests: 13 }) }, enabled, 120_000);
  assert.deepEqual(kinds(stall.events), ['stall']);
});

test('lag alerts once the skipped count reaches the minimum and recovers at zero', () => {
  assert.deepEqual(decideLag(false, 0, 1).events, []);
  assert.deepEqual(decideLag(false, 3, 0).events, []);
  const open = decideLag(false, 2, 1);
  assert.equal(open.open, true);
  assert.equal(open.events[0].kind, 'lag');
  assert.equal(open.events[0].target, 'nginx-monitor');
  assert.match(open.events[0].reason, /skipped 2/);
  const recovered = decideLag(true, 0, 1);
  assert.equal(recovered.open, false);
  assert.equal(recovered.events[0].recovery, true);
});

test('down and a bad page share the confirmation streak', () => {
  const cfg = config({ alertAfterSamples: 3 });
  let state = initialUrlState();
  const seen = [];
  for (const type of ['down', 'bad_status_page', 'down']) {
    const decided = decideUrl(state, { type, url: URL }, cfg, 0);
    state = decided.state;
    seen.push(kinds(decided.events));
    assert.equal(decided.record.state, type);
  }
  assert.deepEqual(seen, [[], [], ['down']]);
  const switched = decideUrl(state, { type: 'bad_status_page', url: URL }, cfg, 0);
  assert.deepEqual(kinds(switched.events), ['bad_status_page']);
});

test('a gauge waits for consecutive samples and a failed fetch ends the streak', () => {
  const cfg = config({ alertAfterSamples: 2, activeConnectionsThreshold: 10 });
  let state = initialUrlState();
  const step = (observation) => {
    const decided = decideUrl(state, { url: URL, ...observation }, cfg, 0);
    state = decided.state;
    return kinds(decided.events);
  };
  const high = { type: 'ok', sample: sample({ active: 12 }) };
  assert.deepEqual(step(high), []);
  assert.deepEqual(step({ type: 'down' }), []);
  assert.deepEqual(step(high), []);
  assert.deepEqual(step(high), ['active']);
});

test('dropped alerts on the first interval whatever the confirmation count is', () => {
  const cfg = config({ alertAfterSamples: 5 });
  const { state } = decideUrl(initialUrlState(), { type: 'ok', url: URL, sample: sample() }, cfg, 0);
  const next = decideUrl(state, { type: 'ok', url: URL, sample: sample({ accepts: 103 }) }, cfg, 60_000);
  assert.deepEqual(kinds(next.events), ['dropped']);
});

test('a probe waits for the confirmation count', () => {
  const cfg = config({ probeUrl: 'http://127.0.0.1/', alertAfterSamples: 2 });
  const failed = { ok: false, status: 502 };
  const first = decideProbe(initialCondition(), failed, cfg);
  assert.deepEqual([first.state.open, first.events.length], [false, 0]);
  const second = decideProbe(first.state, failed, cfg);
  assert.deepEqual([second.state.open, second.events.length], [true, 1]);
});

test('restarts on one origin merge and another origin stays separate', () => {
  const restart = (url) => ({ scope: 'url', kind: 'restart', url, target: url, reason: 'counters moved backward' });
  const merged = mergeRestarts([
    restart('http://127.0.0.1/a'),
    restart('http://127.0.0.1/b'),
    restart('http://127.0.0.1:81/a'),
  ]);
  assert.deepEqual(merged.map((event) => [event.url, event.reason]), [
    ['http://127.0.0.1/a', 'counters moved backward; also seen at /b'],
    ['http://127.0.0.1:81/a', 'counters moved backward'],
  ]);
});

test('formats how long a condition was open', () => {
  assert.deepEqual([0, 12, 125, 1500].map((minutes) => formatDuration(minutes * 60_000)), ['under 1m', '12m', '2h 5m', '1d 1h']);
});

test('request rates alert above the maximum and below the minimum', () => {
  const cfg = config({ requestRateMax: 10, requestRateMin: 1 });
  let state = initialUrlState();
  let requests = 100;
  let at = 0;
  const step = (added) => {
    requests += added;
    at += 60_000;
    const decided = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests }) }, cfg, at);
    state = decided.state;
    return decided.events.map((event) => `${event.kind}${event.recovery ? ' recovered' : ''}`);
  };
  assert.deepEqual(step(0), []);
  assert.deepEqual(step(600), ['rate_high']);
  assert.deepEqual(step(30), ['rate_high recovered', 'rate_low']);
  assert.deepEqual(step(60), ['rate_low recovered']);

  const off = decideUrl(state, { type: 'ok', url: URL, sample: sample({ requests }) }, config(), at + 60_000);
  assert.deepEqual(off.events, []);
});

test('a slow probe alerts, and a probe without a response leaves the condition open', () => {
  const cfg = config({ probeUrl: 'http://127.0.0.1/health?key=x', probeSlowMs: 500 });
  const slow = decideSlow(initialCondition(), { status: 200, durationMs: 500 }, cfg);
  assert.equal(slow.events[0].reason, 'probe took 500 ms, limit 500 ms');
  assert.equal(slow.events[0].target, 'http://127.0.0.1/health');
  const failed = decideSlow(slow.state, { status: null }, cfg);
  assert.deepEqual([failed.state.open, failed.events], [true, []]);
  const fast = decideSlow(failed.state, { status: 200, durationMs: 20 }, cfg);
  assert.deepEqual([fast.state.open, fast.events[0].recovery], [false, true]);
  assert.deepEqual(decideSlow(initialCondition(), { status: 200, durationMs: 9000 }, { ...cfg, probeSlowMs: 0 }).events, []);
});

test('a certificate close to its expiry alerts and repeats daily', () => {
  const cfg = config({ probeUrl: 'https://127.0.0.1/', certWarnDays: 14 });
  const day = 86_400_000;
  const near = decideCert(initialCondition(), { certExpiresAt: 9.5 * day }, cfg, 0);
  assert.equal(near.events[0].reason, 'certificate expires in 9 day(s), on 1970-01-10');
  assert.equal(near.events[0].repeatMs, day);
  const renewed = decideCert(near.state, { certExpiresAt: 90 * day }, cfg, 0);
  assert.equal(renewed.events[0].recovery, true);
  assert.deepEqual(decideCert(initialCondition(), { certExpiresAt: null }, cfg, 0).events, []);
});
