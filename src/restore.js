import { initialCondition, initialPidState, initialUrlState } from './decide.js';

// After a longer gap the counters may have reset and grown past the old
// values, so an old snapshot is not a safe baseline.
export const RESTORE_MAX_AGE_MS = 60 * 60_000;

const COUNT_FIELDS = ['active', 'accepts', 'handled', 'requests', 'reading', 'writing', 'waiting'];

function enabledUrlKinds(config) {
  return new Set([
    'down',
    'bad_status_page',
    ...(config.droppedConnectionsMin > 0 ? ['dropped'] : []),
    ...(config.activeConnectionsThreshold > 0 ? ['active'] : []),
    ...(config.waitingConnectionsThreshold > 0 ? ['waiting'] : []),
    ...(config.readingConnectionsThreshold > 0 ? ['reading'] : []),
    ...(config.writingConnectionsThreshold > 0 ? ['writing'] : []),
    ...(config.requestStallEnabled ? ['stall'] : []),
    ...(config.capacity ? ['capacity'] : []),
    ...(config.hourlyFactor ? ['hourly'] : []),
    ...(config.anomalyFactor > 1 ? ['rate_anomaly'] : []),
    ...(config.requestRateMax > 0 ? ['rate_high'] : []),
    ...(config.requestRateMin > 0 ? ['rate_low'] : []),
  ]);
}

function baseline(snapshots, url) {
  let missedCycles = 0;
  for (const { at, snapshot } of snapshots) {
    const record = Array.isArray(snapshot.statuses)
      ? snapshot.statuses.find((item) => item?.url === url)
      : undefined;
    if (!record) continue;
    if (record.state !== 'ok') {
      missedCycles += 1;
      continue;
    }
    if (!COUNT_FIELDS.every((field) => Number.isSafeInteger(record[field]) && record[field] >= 0)) break;
    const counts = Object.fromEntries(COUNT_FIELDS.map((field) => [field, record[field]]));
    return { lastGood: { ...counts, at }, missedCycles };
  }
  return { lastGood: null, missedCycles: 0 };
}

// Rebuilds the state a monitor restart would lose: the counter baseline, the
// master pid, and the open conditions. The throttle is not restored, so a
// condition that is still true posts again once. Returns null when there is no
// recent snapshot.
export function restoreState(history, config, now) {
  const snapshots = (Array.isArray(history) ? history : [])
    .map((snapshot) => ({ at: Date.parse(snapshot?.timestamp), snapshot }))
    .filter(({ at }) => at <= now && now - at <= RESTORE_MAX_AGE_MS);
  if (snapshots.length === 0) return null;

  const urlStates = new Map(config.statusUrls.map((url) => [
    url,
    { ...initialUrlState(), ...baseline(snapshots, url) },
  ]));
  const pidSnapshot = snapshots.find(({ snapshot }) => Number.isSafeInteger(snapshot.masterPid));
  const restored = {
    checks: new Map(),
    extraProbes: extraProbeStates(config),
    urlStates,
    probe: initialCondition(),
    slow: initialCondition(),
    cert: initialCondition(),
    configTestOpen: false,
    lagOpen: false,
    pidState: {
      ...initialPidState(),
      pid: config.nginxPidFile && pidSnapshot ? pidSnapshot.snapshot.masterPid : null,
    },
    openedAt: {},
  };

  const urlKinds = enabledUrlKinds(config);
  const reopen = ({ target, kind }) => {
    if ((target === 'nginx-monitor' && ((kind === 'rss' && config.rssLimit)
      || (kind === 'cpu' && config.cpuLimit) || (kind === 'loop_delay' && config.loopLimit)))
      || (kind === 'workers' && target === 'nginx-workers' && config.minWorkers)
      || (kind === 'dns' && target === 'dns' && config.dnsName)
      || (kind === 'config_read' && target === 'nginx-config' && config.configWatch)) {
      restored.checks.set(kind, target);
      return true;
    }
    if (urlStates.has(target) && urlKinds.has(kind)) {
      urlStates.get(target).open[kind] = true;
      return true;
    }
    const probe = config.probes.find((entry) => entry.target === target);
    if (probe) {
      const state = restored.extraProbes.get(target) ?? restored;
      if (kind === 'probe') state.probe.open = true;
      else if (kind === 'slow' && probe.slowMs > 0) state.slow.open = true;
      else if (kind === 'cert' && new URL(probe.url).protocol === 'https:' && probe.certWarnDays > 0) state.cert.open = true;
      else return false;
      return true;
    }
    if (kind === 'config_test' && target === 'nginx' && config.nginxTestEnabled) {
      restored.configTestOpen = true;
      return true;
    }
    if (kind === 'config_test' && target === 'nginx-pid' && config.nginxPidFile) {
      restored.pidState.open = true;
      return true;
    }
    if (kind === 'lag' && target === 'nginx-monitor' && config.skippedCyclesMin > 0) {
      restored.lagOpen = true;
      return true;
    }
    return false;
  };
  const [latest] = snapshots;
  for (const item of Array.isArray(latest.snapshot.open) ? latest.snapshot.open : []) {
    if (!item || !reopen(item)) continue;
    const since = Date.parse(item.since);
    restored.openedAt[`${item.target}::${item.kind}`] = since <= now ? since : latest.at;
  }
  return restored;
}

export function extraProbeStates(config) {
  return new Map(config.probes.slice(1).map(({ target }) => [target, {
    probe: initialCondition(), slow: initialCondition(), cert: initialCondition(),
  }]));
}
