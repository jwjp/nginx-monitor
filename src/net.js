import { Resolver } from 'node:dns/promises';

// Only short codes are reported. An error message can repeat a URL or a header.
export function describeFetchError(error, timeoutMs) {
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
    return `timeout after ${timeoutMs} ms`;
  }
  const code = error?.cause?.code ?? error?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) && code !== 'ABORT_ERR') return code;
  return 'network error';
}

// A probe URL can carry a key in its query, so labels keep only the origin and path.
export function displayUrl(value) {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return 'invalid URL';
  }
}

export async function heartbeat(url, fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(url, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

export async function dnsMatches(name, expected) {
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  try {
    const records = await Promise.all([resolver.resolve4(name), resolver.resolve6(name)]
      .map((query) => query.catch((error) => {
        if (error.code === 'ENODATA') return [];
        throw error;
      })));
    const ips = records.flat();
    return ips.length > 0 && ips.every((ip) => expected.includes(ip));
  } catch {
    return false;
  }
}
