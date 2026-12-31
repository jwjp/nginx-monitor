import { readHistoryFile, writePrivateJson } from './history.js';
import { describeFetchError } from './net.js';

// Slack reads <, > and & as control syntax, so `nginx -t` stderr that echoes
// config text could otherwise post a link or a <!channel> mention.
export function escapeSlack(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function formatAlert({ target, kind, at, reason, recovery }, deliveredAt = at, monitorName = '') {
  const stamp = new Date(at).toISOString();
  const label = recovery ? `${kind} recovered` : kind;
  const late = deliveredAt !== at ? `\ndelivered late at ${new Date(deliveredAt).toISOString()}` : '';
  // Every host watches the same loopback URL, so the name tells them apart.
  const host = monitorName ? `${escapeSlack(monitorName)} ` : '';
  return `[nginx] ${host}${escapeSlack(target)} ${label}\n${stamp}\n${escapeSlack(reason)}${late}`;
}

export function gateAlert(sent, event, now, durationMs) {
  const key = `${event.target}::${event.kind}`;
  if (event.release) {
    if (sent[key] === undefined) return { send: false, sent };
    const next = { ...sent };
    delete next[key];
    return { send: false, sent: next };
  }
  if (event.recovery) {
    const next = { ...sent };
    delete next[key];
    return { send: true, sent: next };
  }
  // These are events, not conditions that stay true, so each one sends.
  if (event.instant || event.escalated || event.kind === 'restart' || event.kind === 'summary') return { send: true, sent };
  const last = sent[key];
  if (last !== undefined && (event.once === true || now - last < Math.max(durationMs, event.repeatMs ?? 0))) {
    return { send: false, sent };
  }
  return { send: true, sent: { ...sent, [key]: now } };
}

export const MAX_QUEUED_RESTARTS = 10;

// Each restart is its own event, so a queued restart is never replaced by a
// later one. Every other kind keeps one queued copy per target and kind.
export function queueKey(event) {
  const key = `${event.target}::${event.kind}`;
  return event.kind === 'restart' ? `${key}::${event.at}` : key;
}

// Keeps the newest restarts for a target when Slack stays unreachable.
export function queueUndelivered(undelivered, event) {
  const next = { ...undelivered, [queueKey(event)]: event };
  if (event.kind !== 'restart') return next;
  const restarts = Object.entries(next)
    .filter(([, queued]) => queued.kind === 'restart' && queued.target === event.target)
    .sort(([, a], [, b]) => a.at - b.at);
  for (const [key] of restarts.slice(0, Math.max(0, restarts.length - MAX_QUEUED_RESTARTS))) {
    delete next[key];
  }
  return next;
}

// A failed post stays queued because the next cycle will not build that event
// again. A newer incident for the same target and kind replaces the queued
// copy. Every queued event is older than this cycle, so the whole backlog goes
// first, oldest first, which also puts an incident ahead of its recovery.
export function orderDeliveries(events, undelivered = {}) {
  const pending = undelivered ?? {};
  const replaced = new Set();
  for (const event of events) {
    if (!event.release && !event.recovery) replaced.add(queueKey(event));
  }
  const backlog = Object.entries(pending)
    .filter(([key]) => !replaced.has(key))
    .map(([, event]) => event)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return [...backlog, ...events];
}

export class SlackStatusError extends Error {
  constructor(status, retryAfter) {
    super(`HTTP ${status}`);
    this.name = 'SlackStatusError';
    if (status === 429 && /^\d+$/.test(retryAfter)) this.retryMs = Math.min(Number(retryAfter), 86400) * 1000;
  }
}

export function describeSlackError(error, timeoutMs) {
  return error instanceof SlackStatusError ? error.message : describeFetchError(error, timeoutMs);
}

export async function sendSlack(webhookUrl, text, { timeoutMs, blocks = false, fetchImpl = globalThis.fetch }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(webhookUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(blocks ? {
        text, blocks: [{ type: 'section', text: { type: 'plain_text', text: text.slice(0, 2999) } }],
      } : { text }),
      signal: controller.signal,
    });
    await response.body?.cancel();
    if (response.status < 200 || response.status >= 300) {
      throw new SlackStatusError(response.status, response.headers?.get('retry-after'));
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function saveQueue(file, pending) {
  // Config-test stderr can contain private configuration text.
  const entries = Object.values(pending).map(({ target, kind, at, reason }) => ({
    schemaVersion: 1, target, kind, at, reason: target === 'nginx' ? 'nginx -t failed' : reason,
  }));
  await writePrivateJson(file, entries);
}

export async function loadQueue(file, config) {
  const targets = new Set([...config.statusUrls, ...config.probes.map(({ target }) => target),
    'nginx', 'nginx-pid', 'nginx-monitor', 'nginx-workers', 'nginx-config', 'dns']);
  const kinds = new Set(['down', 'bad_status_page', 'dropped', 'active', 'waiting', 'reading',
    'writing', 'stall', 'rate_high', 'rate_low', 'rate_anomaly', 'probe', 'slow', 'cert',
    'rss', 'cpu', 'loop_delay', 'mute_end', 'capacity', 'hourly', 'workers', 'config_read', 'worker_change', 'dns', 'file_change', 'certificate_change',
    'config_test', 'restart', 'lag', 'summary']);
  let pending = {};
  for (const entry of await readHistoryFile(file)) {
    if (!targets.has(entry?.target) || !kinds.has(entry.kind) || typeof entry.reason !== 'string'
      || !Number.isSafeInteger(entry.at) || !Number.isFinite(new Date(entry.at).getTime())) continue;
    const { target, kind, at, reason } = entry;
    pending = queueUndelivered(pending, { target, kind, at, reason });
  }
  return pending;
}

export function decorateAlert(ctx, event, at, active) {
  const key = event.target + '::' + event.kind;
  if (event.release) {
    ctx.stats.delete(key);
    return;
  }
  if (event.instant || ['summary', 'restart'].includes(event.kind)) return;
  const stat = ctx.stats.get(key) ?? { failures: 0, peak: 0, escalated: false };
  stat.peak = Math.max(stat.peak, active);
  if (event.recovery) {
    if (ctx.config.richSlack) event.reason += ' | failing samples ' + stat.failures + ' | peak active ' + stat.peak;
    return;
  }
  if (!stat.failures) {
    const starts = (ctx.starts.get(key) ?? []).filter((time) => at - time < 3600000);
    starts.push(at);
    ctx.starts.set(key, starts.slice(-3));
    stat.flapping = starts.length >= 3;
  }
  stat.failures++;
  if (stat.flapping && ctx.config.richSlack) event.reason += ' | flapping (3+ incidents in 1h)';
  if (ctx.config.escalateMs && !stat.escalated && at - ctx.openedAt[key] >= ctx.config.escalateMs) {
    event.escalated = true;
    stat.escalated = true;
    event.reason = 'CRITICAL escalation | ' + event.reason;
  }
  ctx.stats.set(key, stat);
}

export function alertText(event, at, config) {
  const text = formatAlert(event, at, config.monitorName);
  if (!config.richSlack) return text;
  const critical = event.escalated || ['down', 'probe', 'workers', 'dns'].includes(event.kind);
  const level = event.recovery || event.instant || ['summary', 'restart'].includes(event.kind)
    ? 'INFO' : critical ? 'CRITICAL' : 'WARNING';
  return level + ' ' + text;
}
