import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { describeFetchError } from './net.js';

export function parseAcceptedStatuses(value) {
  const parts = String(value).split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error('PROBE_ACCEPTED_STATUSES is empty.');
  }

  const ranges = [];
  for (const part of parts) {
    const range = /^(\d{3})-(\d{3})$/.exec(part);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start > end) {
        throw new Error('PROBE_ACCEPTED_STATUSES has a descending range.');
      }
      ranges.push([start, end]);
      continue;
    }
    if (!/^\d{3}$/.test(part)) {
      throw new Error('PROBE_ACCEPTED_STATUSES must be a status, a list, or a range.');
    }
    const code = Number(part);
    ranges.push([code, code]);
  }
  return ranges;
}

export function statusAccepted(status, ranges) {
  return ranges.some(([start, end]) => status >= start && status <= end);
}

// fetch cannot set the Host header or show the certificate, so the probe uses
// node:http. PROBE_HOST changes the name that is asked for, never the address.
function requestHeaders(url, { signal, host, ca }) {
  const target = new URL(url);
  const secure = target.protocol === 'https:';
  const options = {
    method: 'GET',
    // A new connection every time also measures the connect and TLS time, and a
    // resumed TLS session would not show the certificate.
    agent: false,
    signal,
    headers: { accept: '*/*', 'user-agent': 'nginx-monitor' },
  };
  if (host) options.headers.host = host;
  if (secure) {
    const name = host?.replace(/:\d+$/, '');
    if (name && isIP(name) === 0) options.servername = name;
    if (ca) options.ca = ca;
  }
  return new Promise((resolve, reject) => {
    const request = (secure ? https : http).request(target, options, (response) => {
      const validTo = secure ? Date.parse(response.socket.getPeerCertificate()?.valid_to) : NaN;
      response.on('error', () => {});
      response.destroy();
      resolve({ status: response.statusCode, certExpiresAt: Number.isNaN(validTo) ? null : validTo });
    });
    request.on('error', reject);
    request.end();
  });
}

export async function fetchProbe(url, { timeoutMs, ranges, host = null, ca }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = performance.now();
  try {
    const { status, certExpiresAt } = await requestHeaders(url, { signal: controller.signal, host, ca });
    const redirect = status >= 300 && status < 400;
    return {
      ok: !redirect && statusAccepted(status, ranges),
      status,
      durationMs: Math.round(performance.now() - startedAt),
      certExpiresAt,
    };
  } catch (error) {
    return { ok: false, status: null, error: describeFetchError(error, timeoutMs) };
  } finally {
    clearTimeout(timer);
  }
}
