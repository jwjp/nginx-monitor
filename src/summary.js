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

const DAY = 86400000;

export function addDaily(days, snapshot) {
  const at = Date.parse(snapshot.timestamp);
  const date = snapshot.timestamp.slice(0, 10);
  const next = days.filter((d) => d?.date && Date.parse(d.date) > Date.parse(date) - 30 * DAY);
  let day = next.find((d) => d.date === date);
  const previous = next[0];
  if (!day) {
    day = { date, samples: 0, ok: 0, incidents: 0, recoveries: 0, recoveryMs: 0,
      latency: {}, hours: [], since: previous?.since ?? null, last: previous?.last ?? null, transitions: [] };
    next.unshift(day);
  }
  const healthy = snapshot.statuses.every((s) => s.state === 'ok')
    && snapshot.probes.every((p) => p.ok);
  day.samples++;
  if (healthy) day.ok++;
  const current = { at, healthy, active: snapshot.statuses.reduce((n, s) => n + (s.active ?? 0), 0) };
  if (healthy && day.since != null) {
    day.recoveries++;
    day.recoveryMs += at - day.since;
    day.since = null;
  } else if (!healthy && day.since == null) {
    day.incidents++;
    day.since = at;
  }
  if (healthy !== (day.last?.healthy ?? true)) {
    day.transitions.push({ before: day.last, after: current });
    day.transitions = day.transitions.slice(-100);
  }
  day.last = current;
  for (const probe of snapshot.probes) {
    if (Number.isFinite(probe.durationMs)) {
      const bucket = Math.round(probe.durationMs);
      day.latency[bucket] = (day.latency[bucket] ?? 0) + 1;
    }
  }
  for (const s of snapshot.statuses) {
    if (!s.deltas || !(s.elapsedSeconds > 0) || snapshot.maintenance) continue;
    const hour = new Date(at).getUTCHours();
    let row = day.hours.find((r) => r.hour === hour && r.url === s.url);
    if (!row) {
      row = { hour, url: s.url, requests: 0, seconds: 0 };
      day.hours.push(row);
    }
    row.requests += s.deltas.requests;
    row.seconds += s.elapsedSeconds;
  }
  return next;
}

export function hourlyRates(days, at, urls) {
  const today = new Date(at).toISOString().slice(0, 10);
  const hour = new Date(at).getUTCHours();
  const rates = {};
  for (const url of urls) {
    const rows = days.filter((d) => d.date < today && at - Date.parse(d.date) < 31 * DAY)
      .flatMap((d) => d.hours).filter((r) => r.url === url && r.hour === hour);
    if (rows.length >= 3) rates[url] = rows.reduce((n, r) => n + r.requests / r.seconds, 0) / rows.length;
  }
  return rates;
}

export function report(days, count, now) {
  const today = Math.floor(now / DAY) * DAY;
  const rows = days.filter((d) => Date.parse(d.date) <= today && Date.parse(d.date) > today - count * DAY);
  const total = (key) => rows.reduce((sum, row) => sum + row[key], 0);
  const histogram = new Map();
  for (const row of rows) {
    for (const [ms, n] of Object.entries(row.latency)) histogram.set(+ms, (histogram.get(+ms) ?? 0) + n);
  }
  const times = [...histogram].sort(([a], [b]) => a - b);
  function percentile(p) {
    let rank = Math.ceil(times.reduce((n, [, size]) => n + size, 0) * p);
    for (const [ms, size] of times) if ((rank -= size) <= 0) return ms;
    return null;
  }
  return {
    days: count, samples: total('samples'),
    availabilityPercent: total('samples') ? +(100 * total('ok') / total('samples')).toFixed(3) : null,
    incidents: total('incidents'), recoveries: total('recoveries'),
    mttrSeconds: total('recoveries') ? total('recoveryMs') / total('recoveries') / 1000 : null,
    p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99),
  };
}
