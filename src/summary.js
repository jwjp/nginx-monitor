export const SUMMARY_WINDOW_MS = 24 * 60 * 60_000;

function integer(value) {
  return Number.isSafeInteger(value) ? value : 0;
}

function summarizeUrl(url, records) {
  const good = records.filter((record) => record.state === 'ok');
  const down = records.filter((record) => record.state === 'down').length;
  const bad = records.length - good.length - down;
  const failures = down || bad ? `, down ${down}, bad_status_page ${bad}` : '';
  const total = (field) => good.reduce((sum, record) => sum + integer(record.deltas?.[field]), 0);
  const peak = good.reduce((max, record) => Math.max(max, integer(record.active)), 0);
  const restarts = good.filter((record) => record.restart === true).length;
  return `${url}: ${good.length}/${records.length} samples ok${failures}, peak active ${peak}, `
    + `requests ${total('requests')}, dropped ${Math.max(0, total('dropped'))}, restarts ${restarts}`;
}

function summarizeProbes(target, probes) {
  const ok = probes.filter((probe) => probe.ok).length;
  const times = probes.map((probe) => probe.durationMs)
    .filter((ms) => Number.isFinite(ms) && ms >= 0)
    .sort((a, b) => a - b);
  const result = `probe${target ? ' ' + target : ''}: ${ok}/${probes.length} ok`;
  if (!times.length) return `${result}, no response times`;
  const p95 = times[Math.ceil(times.length * 0.95) - 1];
  return `${result}, p95 ${p95} ms, slowest ${times.at(-1)} ms`;
}

// Reads only the history file, so it covers at most MAX_HISTORY snapshots.
export function summarize(history, now) {
  const snapshots = (Array.isArray(history) ? history : []).filter((snapshot) => {
    if (typeof snapshot?.timestamp !== 'string' || !Array.isArray(snapshot.statuses)) return false;
    const at = Date.parse(snapshot.timestamp);
    return at <= now && now - at <= SUMMARY_WINDOW_MS;
  });
  if (snapshots.length === 0) return 'last 24h: no samples in the history file';

  const byUrl = new Map();
  for (const snapshot of snapshots) {
    for (const record of snapshot.statuses) {
      if (typeof record?.url !== 'string' || !record.url) continue;
      if (!['ok', 'down', 'bad_status_page'].includes(record.state)) continue;
      if (!byUrl.has(record.url)) byUrl.set(record.url, []);
      byUrl.get(record.url).push(record);
    }
  }
  const lines = [`last 24h: ${snapshots.length} cycles`];
  for (const [url, records] of byUrl) lines.push(summarizeUrl(url, records));

  const byProbe = new Map();
  for (const snapshot of snapshots) {
    for (const probe of Array.isArray(snapshot.probes) ? snapshot.probes : [snapshot.probe]) {
      if (typeof probe?.ok !== 'boolean') continue;
      const target = typeof probe.target === 'string' ? probe.target : '';
      if (!byProbe.has(target)) byProbe.set(target, []);
      byProbe.get(target).push(probe);
    }
  }
  for (const [target, probes] of byProbe) lines.push(summarizeProbes(target, probes));
  for (const [field, label] of [['configTestOk', 'nginx -t'], ['pidCheckOk', 'pid file']]) {
    const failures = snapshots.filter((snapshot) => snapshot[field] === false).length;
    if (failures) lines.push(`${label} failures: ${failures}`);
  }
  const queued = snapshots.reduce((max, snapshot) => Math.max(max, integer(snapshot.undelivered)), 0);
  if (queued) lines.push(`peak queued Slack messages: ${queued}`);
  const skipped = snapshots.reduce((sum, snapshot) => sum + integer(snapshot.skippedCycles), 0);
  if (skipped > 0) lines.push(`skipped cycles: ${skipped}`);
  const latest = snapshots[0].open;
  const open = Array.isArray(latest)
    ? latest.filter((item) => typeof item?.kind === 'string' && typeof item.target === 'string')
    : [];
  lines.push(open.length === 0 ? 'open: none' : `open: ${open.map((item) => `${item.kind} ${item.target}`).join(', ')}`);
  return lines.join('\n');
}
