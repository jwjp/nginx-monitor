import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { isLoopbackHost } from './config.js';

function sha256(value) {
  return createHash('sha256').update(value).digest();
}

export function parseLimit(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

export function authorizeStatus({ host, token, authorization }) {
  if (!token) return isLoopbackHost(host);
  // Hash both sides so timingSafeEqual always sees equal-length digests.
  const header = typeof authorization === 'string' ? authorization : '';
  return timingSafeEqual(sha256(header), sha256(`Bearer ${token}`));
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function createStatusServer({ host, token, readHistory, isHealthy = () => true, rateLimit = 0 }) {
  const clients = new Map();
  let reset = Date.now() + 60000;
  return http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      const ok = isHealthy();
      sendJson(res, ok ? 200 : 503, { ok });
      return;
    }

    if (req.method !== 'GET' || url.pathname !== '/status') {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    if (rateLimit) {
      if (Date.now() >= reset) {
        clients.clear();
        reset = Date.now() + 60000;
      }
      const ip = req.socket.remoteAddress;
      const used = clients.get(ip) ?? 0;
      if (used >= rateLimit || (!used && clients.size >= 4096)) {
        res.setHeader('Retry-After', Math.ceil((reset - Date.now()) / 1000));
        return sendJson(res, 429, { error: 'rate_limited' });
      }
      clients.set(ip, used + 1);
    }
    const authorized = authorizeStatus({
      host,
      token,
      authorization: req.headers.authorization,
    });
    if (!authorized) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    try {
      const history = await readHistory();
      const limit = parseLimit(url.searchParams.get('limit'));
      const payload = limit !== null && Array.isArray(history) ? history.slice(0, limit) : history;
      sendJson(res, 200, payload);
    } catch {
      console.error('status history is unreadable');
      sendJson(res, 500, { error: 'unavailable' });
    }
  });
}
