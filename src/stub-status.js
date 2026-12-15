import { describeFetchError } from './net.js';

export const BODY_CAP = 64 * 1024;

const ACTIVE_LINE = /^Active connections: ?(\d+)$/;
const COUNTER_LINE = /^(\d+) (\d+) (\d+)$/;
const ACTIVITY_LINE = /^Reading: ?(\d+) Writing: ?(\d+) Waiting: ?(\d+)$/;

function parseCount(raw) {
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export function parseStubStatus(body) {
  if (typeof body !== 'string') return { ok: false, reason: 'bad_status_page' };
  const lines = body.split(/[\r\n]+/);
  const content = lines
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line !== '');
  if (content.length !== 4) return { ok: false, reason: 'bad_status_page' };
  if (content[1] !== 'server accepts handled requests') {
    return { ok: false, reason: 'bad_status_page' };
  }

  const active = ACTIVE_LINE.exec(content[0]);
  const counters = COUNTER_LINE.exec(content[2]);
  const activity = ACTIVITY_LINE.exec(content[3]);
  if (!active || !counters || !activity) return { ok: false, reason: 'bad_status_page' };

  const parsed = [active[1], counters[1], counters[2], counters[3], activity[1], activity[2], activity[3]]
    .map(parseCount);
  if (parsed.some((value) => value === null)) return { ok: false, reason: 'bad_status_page' };

  return {
    ok: true,
    sample: {
      active: parsed[0],
      accepts: parsed[1],
      handled: parsed[2],
      requests: parsed[3],
      reading: parsed[4],
      writing: parsed[5],
      waiting: parsed[6],
    },
  };
}

export function diffSamples(previous, current) {
  const accepts = current.accepts - previous.accepts;
  const handled = current.handled - previous.handled;
  const requests = current.requests - previous.requests;
  if (accepts < 0 || handled < 0 || requests < 0) {
    return { restart: true };
  }
  return {
    restart: false,
    accepts,
    handled,
    requests,
    dropped: accepts - handled,
  };
}

export function elapsedSeconds(previousAt, at) {
  return Math.max(0, Math.round((at - previousAt) / 1000));
}

async function readCapped(response, cap) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > cap) {
    await response.body?.cancel();
    return { oversize: true };
  }

  const chunks = [];
  let size = 0;
  // Leaving the loop early cancels the body.
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > cap) return { oversize: true };
    chunks.push(chunk);
  }
  return { text: Buffer.concat(chunks).toString('utf8') };
}

function classify(text) {
  const parsed = parseStubStatus(text);
  if (!parsed.ok) return { type: 'bad_status_page' };
  return { type: 'ok', sample: parsed.sample };
}

// Parallel fetches to one origin reach NGINX in any order, so the number of own
// requests between two samples would vary. Stall detection needs it constant.
export async function fetchAllStatus(urls, options, { ordered = false } = {}) {
  const groups = new Map();
  for (const url of urls) {
    const key = ordered ? new URL(url).origin : url;
    groups.set(key, [...(groups.get(key) ?? []), url]);
  }
  const results = new Map();
  await Promise.all([...groups.values()].map(async (group) => {
    for (const url of group) results.set(url, { url, ...await fetchStubStatus(url, options) });
  }));
  return urls.map((url) => results.get(url));
}

const DROP_RECHECKS = 2;

// NGINX updates accepts and handled one after the other, so a busy server shows
// connections between the two. Those are handled a moment later, but a dropped
// connection stays in the gap, so the gap is read again before it counts.
export async function recheckDropped(observation, lastGood, min, fetchAgain) {
  let current = observation;
  for (let i = 0; i < DROP_RECHECKS; i += 1) {
    if (!(min > 0) || !lastGood || current.type !== 'ok') return current;
    const diff = diffSamples(lastGood, current.sample);
    if (diff.restart || diff.dropped < min) return current;
    const again = await fetchAgain(observation.url);
    if (again.type !== 'ok') return current;
    current = { url: observation.url, ...again };
  }
  return current;
}

export async function fetchStubStatus(url, { timeoutMs, fetchImpl = globalThis.fetch }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      const redirect = response.status >= 300 && response.status < 400;
      return { type: 'down', reason: `${redirect ? 'redirect' : 'HTTP'} ${response.status}` };
    }
    const body = await readCapped(response, BODY_CAP);
    if (body.oversize) return { type: 'down', reason: 'body over 64 KiB' };
    return classify(body.text);
  } catch (error) {
    return { type: 'down', reason: describeFetchError(error, timeoutMs) };
  } finally {
    clearTimeout(timer);
  }
}
