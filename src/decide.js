import { diffSamples, elapsedSeconds } from './stub-status.js';
import { displayUrl } from './net.js';

export function initialUrlState() {
  return {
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

// A condition that flaps around its threshold would otherwise send an
// incident and a recovery every cycle, because a recovery clears the throttle.
export function recoverAfter(config) {
  const value = config?.recoverAfterSamples;
  return Number.isInteger(value) && value >= 1 ? value : 1;
}

export function alertAfter(config) {
  const value = config?.alertAfterSamples;
  return Number.isInteger(value) && value >= 1 ? value : 1;
}

function cloneState(state) {
  return {
    lastGood: state.lastGood ? { ...state.lastGood } : null,
    seenBusySample: state.seenBusySample,
    quietSamples: state.quietSamples,
    missedCycles: state.missedCycles,
    open: { ...state.open },
    failStreak: { ...(state.failStreak ?? {}) },
    clearStreak: { ...(state.clearStreak ?? {}) },
  };
}

function alert(events, fields) {
  events.push({ recovery: false, release: false, once: false, ...fields });
}

function recover(events, fields) {
  events.push({ recovery: true, release: false, once: false, ...fields });
}

function release(next, events, kind, target, url) {
  if (!next.open[kind]) return;
  events.push({
    scope: 'url',
    url,
    kind,
    target,
    recovery: false,
    release: true,
    once: false,
    reason: '',
  });
  next.open[kind] = false;
}

function setFailure(next, events, kind, target, url, reason, extra = {}) {
  alert(events, { scope: 'url', url, kind, target, reason, ...extra });
  next.open[kind] = true;
  next.clearStreak[kind] = 0;
}

// An open condition is already confirmed, so only a new one waits.
function confirmed(next, streak, config, isOpen) {
  next.failStreak[streak] = (next.failStreak[streak] ?? 0) + 1;
  return isOpen || next.failStreak[streak] >= alertAfter(config);
}

// The streak is not reset on recovery. If the recovery post fails and the
// condition is reopened, the next clear sample recovers it again at once.
function clearFailure(next, events, kind, target, url, reason, hold = 1) {
  if (!next.open[kind]) return;
  next.clearStreak[kind] = (next.clearStreak[kind] ?? 0) + 1;
  if (next.clearStreak[kind] < hold) return;
  recover(events, { scope: 'url', url, kind, target, reason });
  next.open[kind] = false;
}

function evaluateGauges(next, events, counts, config, target, url) {
  evaluateGauge(next, events, {
    kind: 'active',
    threshold: config.activeConnectionsThreshold,
    value: counts.active,
    label: 'active connections',
    target,
    url,
    config,
  });
  evaluateGauge(next, events, {
    kind: 'waiting',
    threshold: config.waitingConnectionsThreshold,
    value: counts.waiting,
    label: 'waiting connections',
    target,
    url,
    config,
  });
  evaluateGauge(next, events, {
    kind: 'reading',
    threshold: config.readingConnectionsThreshold,
    value: counts.reading,
    label: 'reading connections',
    target,
    url,
    config,
  });
  evaluateGauge(next, events, {
    kind: 'writing',
    threshold: config.writingConnectionsThreshold,
    value: counts.writing,
    label: 'writing connections',
    target,
    url,
    config,
  });
}

function evaluateGauge(next, events, { kind, threshold, value, label, target, url, config }) {
  const firing = threshold > 0 && value >= threshold;
  if (firing) {
    if (!confirmed(next, kind, config, next.open[kind])) return;
    setFailure(next, events, kind, target, url, `${label} ${value} reached ${threshold}`);
    return;
  }
  next.failStreak[kind] = 0;
  clearFailure(next, events, kind, target, url, `${label} ${value} are below ${threshold}`, recoverAfter(config));
}

// Requests per second over the interval, the monitor's own requests included.
function evaluateRates(next, events, requestsDelta, elapsed, config, target, url) {
  if (elapsed <= 0) return;
  const rate = requestsDelta / elapsed;
  const max = config.requestRateMax ?? 0;
  const min = config.requestRateMin ?? 0;
  const check = (kind, firing, incident, recovery) => {
    if (firing) {
      if (confirmed(next, kind, config, next.open[kind])) setFailure(next, events, kind, target, url, incident);
      return;
    }
    next.failStreak[kind] = 0;
    clearFailure(next, events, kind, target, url, recovery, recoverAfter(config));
  };
  const text = `${rate.toFixed(1)} requests/s`;
  check('rate_high', max > 0 && rate >= max, `${text} reached ${max}`, `${text} is below ${max}`);
  check('rate_low', min > 0 && rate < min, `${text} fell below ${min}`, `${text} is at least ${min}`);
}

// Every stub_status fetch and every probe is itself counted in `requests`, so
// a delta at or below the monitor's own traffic means no outside request.
function ownRequests(next, config, url) {
  const table = config.ownRequestsByUrl;
  const perCycle = table && Object.prototype.hasOwnProperty.call(table, url)
    ? table[url]
    : (config.ownRequestsPerCycle ?? 0);
  return perCycle * (next.missedCycles + 1);
}

function evaluateStall(next, events, requestsDelta, config, target, url) {
  if (!config.requestStallEnabled) {
    clearFailure(next, events, 'stall', target, url, 'requests are moving');
    next.quietSamples = 0;
    return;
  }
  if (requestsDelta > ownRequests(next, config, url)) {
    next.seenBusySample = true;
    next.quietSamples = 0;
    clearFailure(next, events, 'stall', target, url, 'requests are moving', recoverAfter(config));
    return;
  }
  if (next.seenBusySample) {
    next.quietSamples += 1;
    if (config.requestStallWindows > 0 && next.quietSamples >= config.requestStallWindows) {
      setFailure(
        next,
        events,
        'stall',
        target,
        url,
        `no outside requests for ${next.quietSamples} samples`,
      );
    }
  }
}

function countsOf(sample) {
  return {
    active: sample.active,
    accepts: sample.accepts,
    handled: sample.handled,
    requests: sample.requests,
    reading: sample.reading,
    writing: sample.writing,
    waiting: sample.waiting,
  };
}

export function decideUrl(state, observation, config, at) {
  const next = cloneState(state);
  const events = [];
  const target = observation.url;
  const url = observation.url;

  if (observation.type === 'down' || observation.type === 'bad_status_page') {
    next.quietSamples = 0;
    if (next.lastGood) next.missedCycles += 1;
    // `down` and `bad_status_page` share one streak, so a page that alternates
    // between them still confirms. A failed fetch says nothing about a gauge,
    // so it ends every gauge streak.
    next.failStreak = { fetch: next.failStreak.fetch ?? 0 };
    const isOpen = next.open.down || next.open.bad_status_page;
    if (!confirmed(next, 'fetch', config, isOpen)) {
      return { state: next, events, record: { url, state: observation.type, restart: false } };
    }
  }

  if (observation.type === 'down') {
    release(next, events, 'bad_status_page', target, url);
    const cause = observation.reason ? `: ${observation.reason}` : '';
    setFailure(next, events, 'down', target, url, `stub_status unreachable${cause}`);
    return { state: next, events, record: { url, state: 'down', restart: false } };
  }

  if (observation.type === 'bad_status_page') {
    release(next, events, 'down', target, url);
    setFailure(next, events, 'bad_status_page', target, url, 'stub_status page was not recognized');
    return { state: next, events, record: { url, state: 'bad_status_page', restart: false } };
  }

  const hold = recoverAfter(config);
  next.failStreak.fetch = 0;
  clearFailure(next, events, 'down', target, url, 'stub_status is reachable', hold);
  clearFailure(next, events, 'bad_status_page', target, url, 'stub_status page is valid', hold);

  const counts = countsOf(observation.sample);
  if (!next.lastGood) {
    next.lastGood = { ...counts, at };
    evaluateGauges(next, events, counts, config, target, url);
    return {
      state: next,
      events,
      record: { url, state: 'ok', restart: false, ...counts, elapsedSeconds: null, deltas: null },
    };
  }

  const diff = diffSamples(next.lastGood, counts);
  const elapsed = elapsedSeconds(next.lastGood.at, at);
  if (diff.restart) {
    alert(events, {
      scope: 'url',
      url,
      kind: 'restart',
      target,
      reason: 'counters moved backward',
    });
    release(next, events, 'dropped', target, url);
    release(next, events, 'stall', target, url);
    next.quietSamples = 0;
    next.missedCycles = 0;
    next.lastGood = { ...counts, at };
    evaluateGauges(next, events, counts, config, target, url);
    return {
      state: next,
      events,
      record: {
        url,
        state: 'ok',
        restart: true,
        ...counts,
        elapsedSeconds: elapsed,
        deltas: null,
      },
    };
  }

  if (config.droppedConnectionsMin > 0 && diff.dropped >= config.droppedConnectionsMin) {
    setFailure(next, events, 'dropped', target, url, `dropped ${diff.dropped} connections`);
  } else {
    clearFailure(
      next,
      events,
      'dropped',
      target,
      url,
      `dropped connections fell below ${config.droppedConnectionsMin}`,
      hold,
    );
  }

  evaluateGauges(next, events, counts, config, target, url);
  evaluateRates(next, events, diff.requests, elapsed, config, target, url);
  evaluateStall(next, events, diff.requests, config, target, url);
  next.missedCycles = 0;
  next.lastGood = { ...counts, at };

  return {
    state: next,
    events,
    record: {
      url,
      state: 'ok',
      restart: false,
      ...counts,
      elapsedSeconds: elapsed,
      deltas: {
        accepts: diff.accepts,
        handled: diff.handled,
        requests: diff.requests,
        dropped: diff.dropped,
      },
    },
  };
}

export function decideLag(open, skipped, min) {
  if (min > 0 && skipped >= min) {
    return {
      open: true,
      events: [{
        scope: 'monitor',
        kind: 'lag',
        target: 'nginx-monitor',
        recovery: false,
        release: false,
        once: false,
        reason: `skipped ${skipped} cycle(s) because the previous cycle was still running`,
      }],
    };
  }
  if (open) {
    return {
      open: false,
      events: [{
        scope: 'monitor',
        kind: 'lag',
        target: 'nginx-monitor',
        recovery: true,
        release: false,
        once: false,
        reason: 'cycles are keeping up',
      }],
    };
  }
  return { open: false, events: [] };
}

export function decideProbe(open, result, url, {
  hold = 1,
  clearStreak = 0,
  confirm = 1,
  failStreak = 0,
  host = null,
} = {}) {
  const target = displayUrl(url);
  const statusText = result.status == null ? (result.error ?? 'error') : String(result.status);
  const reason = `${statusText} ${target}${host ? ` as ${host}` : ''}`;
  if (result.ok) {
    if (!open) return { open: false, clearStreak, failStreak: 0, events: [] };
    const streak = clearStreak + 1;
    if (streak < hold) return { open: true, clearStreak: streak, failStreak: 0, events: [] };
    return {
      open: false,
      clearStreak: streak,
      failStreak: 0,
      events: [recoverEvent('probe', target, reason)],
    };
  }
  const fails = failStreak + 1;
  if (!open && fails < confirm) return { open: false, clearStreak: 0, failStreak: fails, events: [] };
  return {
    open: true,
    clearStreak: 0,
    failStreak: fails,
    events: [{
      scope: 'probe',
      kind: 'probe',
      target,
      recovery: false,
      release: false,
      once: false,
      reason,
    }],
  };
}

function recoverEvent(scope, target, reason) {
  return {
    scope,
    kind: scope === 'probe' ? 'probe' : 'config_test',
    target,
    recovery: true,
    release: false,
    once: false,
    reason,
  };
}

export function initialCondition() {
  return { open: false, failStreak: 0, clearStreak: 0 };
}

function decideCondition(state, firing, { confirm, hold }, event) {
  if (firing) {
    const failStreak = state.failStreak + 1;
    const open = state.open || failStreak >= confirm;
    return {
      state: { open, failStreak, clearStreak: 0 },
      events: open ? [{ recovery: false, release: false, once: false, ...event }] : [],
    };
  }
  if (!state.open) return { state: { ...state, failStreak: 0 }, events: [] };
  const clearStreak = state.clearStreak + 1;
  const open = clearStreak < hold;
  return {
    state: { open, failStreak: 0, clearStreak },
    events: open ? [] : [{ recovery: true, release: false, once: false, ...event }],
  };
}

// A probe without a response says nothing about speed, so it only ends the streak.
export function decideSlow(state, result, config) {
  const limit = config.probeSlowMs ?? 0;
  if (limit <= 0) return { state, events: [] };
  if (result.status == null) return { state: { ...state, failStreak: 0 }, events: [] };
  const firing = result.durationMs >= limit;
  return decideCondition(state, firing, { confirm: alertAfter(config), hold: recoverAfter(config) }, {
    scope: 'slow',
    kind: 'slow',
    target: displayUrl(config.probeUrl),
    reason: `probe took ${result.durationMs} ms, limit ${limit} ms`,
  });
}

const DAY_MS = 24 * 60 * 60_000;

export function decideCert(state, result, config, at) {
  const limit = config.certWarnDays ?? 0;
  if (limit <= 0 || result.certExpiresAt == null) return { state, events: [] };
  const left = (result.certExpiresAt - at) / DAY_MS;
  return decideCondition(state, left < limit, { confirm: 1, hold: recoverAfter(config) }, {
    scope: 'cert',
    kind: 'cert',
    target: displayUrl(config.probeUrl),
    reason: `certificate expires in ${Math.floor(left)} day(s), on ${new Date(result.certExpiresAt).toISOString().slice(0, 10)}`,
    // The condition stays true until the renewal, often for days.
    repeatMs: DAY_MS,
  });
}

export function decideConfigTest(open, result) {
  const target = 'nginx';
  if (result.ok) {
    if (!open) return { open: false, events: [] };
    return {
      open: false,
      events: [{
        scope: 'nginx-test',
        kind: 'config_test',
        target,
        recovery: true,
        release: false,
        once: false,
        reason: 'nginx -t passed',
      }],
    };
  }
  const reason = result.stderr ? `nginx -t failed: ${result.stderr}` : 'nginx -t failed';
  return {
    open: true,
    events: [{
      scope: 'nginx-test',
      kind: 'config_test',
      target,
      recovery: false,
      release: false,
      once: false,
      reason,
    }],
  };
}

export function initialPidState() {
  return { pid: null, open: false };
}

export function decidePid(state, result) {
  const target = 'nginx-pid';
  if (!result.ok) {
    return {
      state: { pid: state.pid, open: true },
      pidCheckOk: false,
      masterPid: null,
      events: [{
        scope: 'pid',
        kind: 'config_test',
        target,
        recovery: false,
        release: false,
        once: true,
        reason: 'pid file is missing or malformed',
      }],
    };
  }

  const events = [];
  if (state.open) {
    events.push({
      scope: 'pid',
      kind: 'config_test',
      target,
      recovery: true,
      release: false,
      once: false,
      reason: 'pid file is readable',
    });
  }
  if (state.pid !== null && state.pid !== result.pid) {
    events.push({
      scope: 'pid',
      kind: 'restart',
      target,
      recovery: false,
      release: false,
      once: false,
      reason: `master pid changed from ${state.pid} to ${result.pid}`,
    });
  }
  return {
    state: { pid: result.pid, open: false },
    pidCheckOk: true,
    masterPid: result.pid,
    events,
  };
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
