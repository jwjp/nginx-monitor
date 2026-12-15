import { initialCondition, initialPidState, initialUrlState } from './decide.js';
import { displayUrl } from './net.js';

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
    if (urlStates.has(target) && urlKinds.has(kind)) {
      urlStates.get(target).open[kind] = true;
      return true;
    }
    if (config.probeUrl && target === displayUrl(config.probeUrl)) {
      if (kind === 'probe') restored.probe.open = true;
      else if (kind === 'slow' && config.probeSlowMs > 0) restored.slow.open = true;
      else if (kind === 'cert' && config.certWarnDays > 0) restored.cert.open = true;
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
