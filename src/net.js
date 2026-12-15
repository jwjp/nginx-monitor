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
