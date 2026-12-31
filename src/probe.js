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
function requestHeaders(url, { signal, host, ca, expectedBody, expectedType, expectedHeader, startedAt }) {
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
      const certificate = secure ? response.socket.getPeerCertificate() : null;
      const validTo = Date.parse(certificate?.valid_to);
      const result = {
        status: response.statusCode, certExpiresAt: Number.isNaN(validTo) ? null : validTo,
        fingerprint: certificate?.fingerprint256, durationMs: Math.round(performance.now() - startedAt),
      };
      const finish = (mismatch) => {
        resolve({ ...result, mismatch });
        response.destroy();
      };
      response.on('error', reject);
      if (result.status >= 300 && result.status < 400) return finish();
      const mime = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
      if (expectedType && mime !== expectedType.toLowerCase()) return finish('content type mismatch');
      if (expectedHeader) {
        const i = expectedHeader.indexOf(':');
        if (response.headers[expectedHeader.slice(0, i).toLowerCase()] !== expectedHeader.slice(i + 1).trim()) {
          return finish('header mismatch');
        }
      }
      if (!expectedBody) return finish();
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 65536) return finish('body exceeds 64 KiB');
        chunks.push(chunk);
      });
      response.on('end', () => finish(Buffer.concat(chunks).toString('utf8').includes(expectedBody)
        ? undefined : 'body mismatch'));
    });
    request.on('error', reject);
    request.end();
  });
}

export async function fetchProbe(url, { timeoutMs, ranges, host = null, ca, expectedBody, expectedType, expectedHeader }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = performance.now();
  try {
    const result = await requestHeaders(url, {
      signal: controller.signal, host, ca, startedAt, expectedBody, expectedType, expectedHeader,
    });
    const redirect = result.status >= 300 && result.status < 400;
    return { ...result, ok: !result.mismatch && !redirect && statusAccepted(result.status, ranges) };
  } catch (error) {
    return { ok: false, status: null, error: describeFetchError(error, timeoutMs) };
  } finally {
    clearTimeout(timer);
  }
}
