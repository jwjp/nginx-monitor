export const SUMMARY_WINDOW_MS = 24 * 60 * 60_000;

function summarizeUrl(url, records) {
  const good = records.filter((record) => record.state === 'ok');
  const total = (field) => good.reduce((sum, record) => sum + (record.deltas?.[field] ?? 0), 0);
  const peak = good.reduce((max, record) => Math.max(max, record.active ?? 0), 0);
  const restarts = good.filter((record) => record.restart).length;
  return `${url}: ${good.length}/${records.length} samples ok, peak active ${peak}, `
    + `requests ${total('requests')}, dropped ${total('dropped')}, restarts ${restarts}`;
}

// Reads only the history file, so it covers at most MAX_HISTORY snapshots.
export function summarize(history, now) {
  const snapshots = (Array.isArray(history) ? history : []).filter((snapshot) => {
    const at = Date.parse(snapshot?.timestamp);
    return at <= now && now - at <= SUMMARY_WINDOW_MS;
  });
  if (snapshots.length === 0) return 'last 24h: no samples in the history file';

  const byUrl = new Map();
  for (const snapshot of snapshots) {
    for (const record of snapshot.statuses ?? []) {
      if (!byUrl.has(record.url)) byUrl.set(record.url, []);
      byUrl.get(record.url).push(record);
    }
  }
  const lines = [`last 24h: ${snapshots.length} cycles`];
  for (const [url, records] of byUrl) lines.push(summarizeUrl(url, records));

  const probes = snapshots.map((snapshot) => snapshot.probe).filter(Boolean);
  if (probes.length > 0) {
    const ok = probes.filter((probe) => probe.ok).length;
    const slowest = probes.reduce((max, probe) => Math.max(max, probe.durationMs ?? 0), 0);
    lines.push(`probe: ${ok}/${probes.length} ok, slowest ${slowest} ms`);
  }
  const skipped = snapshots.reduce((sum, snapshot) => sum + (snapshot.skippedCycles ?? 0), 0);
  if (skipped > 0) lines.push(`skipped cycles: ${skipped}`);
  const open = snapshots[0].open ?? [];
  lines.push(open.length === 0 ? 'open: none' : `open: ${open.map((item) => `${item.kind} ${item.target}`).join(', ')}`);
  return lines.join('\n');
}
