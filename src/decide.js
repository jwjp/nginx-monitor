import { diffSamples, elapsedSeconds } from './stub-status.js';
import { displayUrl } from './net.js';

export function initialUrlState() {
  return {
    rates: [],
    lastGood: null,
    seenBusySample: false,
    quietSamples: 0,
    missedCycles: 0,
    open: {
      down: false,
      bad_status_page: false,
      dropped: false,
      active: false,
      waiting: false,
      reading: false,
      writing: false,
      stall: false,
      rate_high: false,
      rate_low: false,
    },
    failStreak: {},
    clearStreak: {},
  };
}

// An event is an incident unless it is marked as a recovery or a release. A
// release closes a condition without a message.
function recoveryOf(event) {
  return { ...event, recovery: true };
}

function cloneState(state) {
  return {
    rates: [...state.rates],
    lastGood: state.lastGood ? { ...state.lastGood } : null,
    seenBusySample: state.seenBusySample,
    quietSamples: state.quietSamples,
    missedCycles: state.missedCycles,
    open: { ...state.open },
    failStreak: { ...state.failStreak },
    clearStreak: { ...state.clearStreak },
  };
}

function urlEvent(kind, url, reason) {
  return { scope: 'url', url, kind, target: url, reason };
}

function release(next, events, kind, url) {
  if (!next.open[kind]) return;
  events.push({ ...urlEvent(kind, url, ''), release: true });
  next.open[kind] = false;
}

function setFailure(next, events, kind, url, reason) {
  events.push(urlEvent(kind, url, reason));
  next.open[kind] = true;
  next.clearStreak[kind] = 0;
}

// An open condition is already confirmed, so only a new one waits.
function confirmed(next, streak, config, isOpen) {
  next.failStreak[streak] = (next.failStreak[streak] ?? 0) + 1;
  return isOpen || next.failStreak[streak] >= config.alertAfterSamples;
}

// A condition that flaps around its threshold would otherwise send an incident
// and a recovery every cycle, because a recovery clears the throttle.
// The streak is not reset on recovery. If the recovery post fails and the
// condition is reopened, the next clear sample recovers it again at once.
function clearFailure(next, events, kind, url, reason, config) {
  if (!next.open[kind]) return;
  next.clearStreak[kind] = (next.clearStreak[kind] ?? 0) + 1;
  if (next.clearStreak[kind] < config.recoverAfterSamples) return;
  events.push(recoveryOf(urlEvent(kind, url, reason)));
  next.open[kind] = false;
}

function evaluateLimit(next, events, kind, url, config, { firing, incident, recovery }) {
  if (firing) {
    if (confirmed(next, kind, config, next.open[kind])) setFailure(next, events, kind, url, incident);
    return;
  }
  next.failStreak[kind] = 0;
  clearFailure(next, events, kind, url, recovery, config);
}

function evaluateGauges(next, events, counts, config, url) {
  if (config.capacity) {
    const percent = counts.active * 100 / config.capacity;
    evaluateLimit(next, events, 'capacity', url, config, {
      firing: percent >= config.capacityPercent,
      incident: 'estimated utilization ' + percent.toFixed(1) + '%',
      recovery: 'estimated utilization below ' + config.capacityPercent + '%',
    });
  }
  for (const [kind, threshold] of [
    ['active', config.activeConnectionsThreshold],
    ['waiting', config.waitingConnectionsThreshold],
    ['reading', config.readingConnectionsThreshold],
    ['writing', config.writingConnectionsThreshold],
  ]) {
    const text = `${kind} connections ${counts[kind]}`;
    evaluateLimit(next, events, kind, url, config, {
      firing: threshold > 0 && counts[kind] >= threshold,
      incident: `${text} reached ${threshold}`,
      recovery: `${text} are below ${threshold}`,
    });
  }
}

// Requests per second over the interval, the monitor's own requests included.
function evaluateRates(next, events, requestsDelta, elapsed, config, url) {
  if (elapsed <= 0) return;
  const rate = requestsDelta / elapsed;
  const { requestRateMax: max, requestRateMin: min } = config;
  const text = `${rate.toFixed(1)} requests/s`;
  const reference = config.hourlyRates?.[url];
  if (config.hourlyFactor && reference > 0 && reference >= config.anomalyMin && !next.missedCycles) {
    evaluateLimit(next, events, 'hourly', url, config, {
      firing: rate >= reference * config.hourlyFactor || rate <= reference / config.hourlyFactor,
      incident: text + ' vs same-hour average ' + reference.toFixed(1),
      recovery: text + ' within same-hour range',
    });
  }
  if (config.anomalyFactor > 1 && !next.missedCycles) {
    // Freeze the reference during excursions so sustained outages cannot train it.
    if (next.rates.length === 15) {
      const median = [...next.rates].sort((a, b) => a - b)[7];
      const firing = median > 0 && median >= config.anomalyMin
        && (rate >= median * config.anomalyFactor || rate <= median / config.anomalyFactor);
      evaluateLimit(next, events, 'rate_anomaly', url, config, {
        firing,
        incident: text + ', baseline ' + median.toFixed(2) + ' requests/s',
        recovery: text + ' returned to the expected range',
      });
      if (!firing) next.rates.shift();
    }
    if (next.rates.length < 15) next.rates.push(rate);
  }
  evaluateLimit(next, events, 'rate_high', url, config, {
    firing: max > 0 && rate >= max,
    incident: `${text} reached ${max}`,
    recovery: `${text} is below ${max}`,
  });
  evaluateLimit(next, events, 'rate_low', url, config, {
    firing: min > 0 && rate < min,
    incident: `${text} fell below ${min}`,
    recovery: `${text} is at least ${min}`,
  });
}

function evaluateStall(next, events, requestsDelta, config, url) {
  if (!config.requestStallEnabled) return;
  // Every stub_status fetch and every probe is itself counted in `requests`, so
  // a delta at or below the monitor's own traffic means no outside request.
  if (requestsDelta > config.ownRequestsByUrl[url] * (next.missedCycles + 1)) {
    next.seenBusySample = true;
    next.quietSamples = 0;
    clearFailure(next, events, 'stall', url, 'requests are moving', config);
    return;
  }
  if (!next.seenBusySample) return;
  next.quietSamples += 1;
  if (config.requestStallWindows > 0 && next.quietSamples >= config.requestStallWindows) {
    setFailure(next, events, 'stall', url, `no outside requests for ${next.quietSamples} samples`);
  }
}

export function decideUrl(state, observation, config, at) {
  const next = cloneState(state);
  const events = [];
  const { url } = observation;

  if (observation.type !== 'ok') {
    const record = { url, state: observation.type, restart: false };
    next.quietSamples = 0;
    if (next.lastGood) next.missedCycles += 1;
    // `down` and `bad_status_page` share one streak, so a page that alternates
    // between them still confirms. A failed fetch says nothing about a gauge,
    // so it ends every gauge streak.
    next.failStreak = { fetch: next.failStreak.fetch ?? 0 };
    const isOpen = next.open.down || next.open.bad_status_page;
    if (!confirmed(next, 'fetch', config, isOpen)) return { state: next, events, record };

    if (observation.type === 'down') {
      release(next, events, 'bad_status_page', url);
      setFailure(next, events, 'down', url, `stub_status unreachable: ${observation.reason}`);
    } else {
      release(next, events, 'down', url);
      setFailure(next, events, 'bad_status_page', url, 'stub_status page was not recognized');
    }
    return { state: next, events, record };
  }

  next.failStreak.fetch = 0;
  clearFailure(next, events, 'down', url, 'stub_status is reachable', config);
  clearFailure(next, events, 'bad_status_page', url, 'stub_status page is valid', config);

  const counts = observation.sample;
  const record = { url, state: 'ok', restart: false, ...counts, elapsedSeconds: null, deltas: null };
  const previous = next.lastGood;
  next.lastGood = { ...counts, at };
  if (!previous) {
    evaluateGauges(next, events, counts, config, url);
    return { state: next, events, record };
  }

  const { restart, ...deltas } = diffSamples(previous, counts);
  record.elapsedSeconds = elapsedSeconds(previous.at, at);
  if (restart) {
    record.restart = true;
    events.push(urlEvent('restart', url, 'counters moved backward'));
    release(next, events, 'dropped', url);
    release(next, events, 'stall', url);
    release(next, events, 'rate_anomaly', url);
    next.rates = [];
    next.failStreak.rate_anomaly = 0;
    next.quietSamples = 0;
    next.missedCycles = 0;
    evaluateGauges(next, events, counts, config, url);
    return { state: next, events, record };
  }

  record.deltas = deltas;
  const min = config.droppedConnectionsMin;
  if (min > 0 && deltas.dropped >= min) {
    setFailure(next, events, 'dropped', url, `dropped ${deltas.dropped} connections`);
  } else {
    clearFailure(next, events, 'dropped', url, `dropped connections fell below ${min}`, config);
  }
  evaluateGauges(next, events, counts, config, url);
  evaluateRates(next, events, deltas.requests, record.elapsedSeconds, config, url);
  evaluateStall(next, events, deltas.requests, config, url);
  next.missedCycles = 0;
  return { state: next, events, record };
}

// A check that alerts at once and recovers on the first good sample.
function decideSwitch(open, firing, event, incident, recovery) {
  if (firing) return { open: true, events: [{ ...event, reason: incident }] };
  return { open: false, events: open ? [recoveryOf({ ...event, reason: recovery })] : [] };
}

export function decideLag(open, skipped, min) {
  return decideSwitch(
    open,
    min > 0 && skipped >= min,
    { scope: 'monitor', kind: 'lag', target: 'nginx-monitor' },
    `skipped ${skipped} cycle(s) because the previous cycle was still running`,
    'cycles are keeping up',
  );
}

export function initialCondition() {
  return { open: false, failStreak: 0, clearStreak: 0 };
}

function decideCondition(state, firing, { alertAfterSamples, recoverAfterSamples }, event) {
  if (firing) {
    const failStreak = state.failStreak + 1;
    const open = state.open || failStreak >= alertAfterSamples;
    return { state: { open, failStreak, clearStreak: 0 }, events: open ? [event] : [] };
  }
  if (!state.open) return { state: { ...state, failStreak: 0 }, events: [] };
  const clearStreak = state.clearStreak + 1;
  const open = clearStreak < recoverAfterSamples;
  return { state: { open, failStreak: 0, clearStreak }, events: open ? [] : [recoveryOf(event)] };
}

export function decideProbe(state, result, config) {
  const target = config.probeTarget ?? displayUrl(config.probeUrl);
  const host = config.probeHost && !target.endsWith(' as ' + config.probeHost) ? ` as ${config.probeHost}` : '';
  return decideCondition(state, !result.ok, config, {
    scope: 'probe',
    kind: 'probe',
    target,
    reason: `${result.status ?? result.error} ${target}${host}${result.mismatch ? ' ' + result.mismatch : ''}`,
  });
}

// A probe without a response says nothing about speed, so it only ends the streak.
export function decideSlow(state, result, config) {
  const limit = config.probeSlowMs;
  if (limit <= 0) return { state, events: [] };
  if (result.status == null) return { state: { ...state, failStreak: 0 }, events: [] };
  return decideCondition(state, result.durationMs >= limit, config, {
    scope: 'slow',
    kind: 'slow',
    target: config.probeTarget ?? displayUrl(config.probeUrl),
    reason: `probe took ${result.durationMs} ms, limit ${limit} ms`,
  });
}

const DAY_MS = 24 * 60 * 60_000;

export function decideCert(state, result, config, at) {
  const limit = config.certWarnDays;
  if (limit <= 0 || result.certExpiresAt == null) return { state, events: [] };
  const left = (result.certExpiresAt - at) / DAY_MS;
  const samples = { alertAfterSamples: 1, recoverAfterSamples: config.recoverAfterSamples };
  return decideCondition(state, left < limit, samples, {
    scope: 'cert',
    kind: 'cert',
    target: config.probeTarget ?? displayUrl(config.probeUrl),
    reason: `certificate expires in ${Math.floor(left)} day(s), on ${new Date(result.certExpiresAt).toISOString().slice(0, 10)}`,
    // The condition stays true until the renewal, often for days.
    repeatMs: DAY_MS,
  });
}

export function decideConfigTest(open, result) {
  return decideSwitch(
    open,
    !result.ok,
    { scope: 'nginx-test', kind: 'config_test', target: 'nginx' },
    `nginx -t failed: ${result.reason}`,
    'nginx -t passed',
  );
}

export function initialPidState() {
  return { pid: null, open: false };
}

export function decidePid(state, result) {
  const base = { scope: 'pid', target: 'nginx-pid' };
  const { open, events } = decideSwitch(
    state.open,
    !result.ok,
    { ...base, kind: 'config_test', once: true },
    result.reason,
    'pid file is readable',
  );
  if (!result.ok) return { state: { pid: state.pid, open }, pidCheckOk: false, masterPid: null, events };
  if (state.pid !== null && state.pid !== result.pid) {
    events.push({ ...base, kind: 'restart', reason: `master pid changed from ${state.pid} to ${result.pid}` });
  }
  return { state: { pid: result.pid, open }, pidCheckOk: true, masterPid: result.pid, events };
}

// Status URLs on one origin read the same counters, and the master pid changes
// on the same restart, so one NGINX restart posts one message.
export function mergeRestarts(events) {
  const byOrigin = new Map();
  const dropped = new Set();
  for (const event of events) {
    if (event.scope !== 'url' || event.kind !== 'restart') continue;
    const { origin, pathname } = new URL(event.url);
    const first = byOrigin.get(origin);
    if (first) {
      first.reason = `${first.reason}; also seen at ${pathname}`;
      dropped.add(event);
    } else {
      byOrigin.set(origin, event);
    }
  }
  const pidRestart = events.find((event) => event.scope === 'pid' && event.kind === 'restart');
  if (pidRestart && byOrigin.size > 0) {
    for (const event of byOrigin.values()) event.reason = `${event.reason}; ${pidRestart.reason}`;
    dropped.add(pidRestart);
  }
  return events.filter((event) => !dropped.has(event));
}

export function formatDuration(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'under 1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
