/** A same-origin-only request which cannot be issued by HTML forms or cross-site
 * scripts (no CORS). Do not attach our marker or credentials to arbitrary URLs. */
export function apiFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input, location.href);
  if (url.origin !== location.origin) return Promise.reject(new Error("拒绝跨来源 API"));
  const headers = new Headers(init.headers);
  headers.set('X-Nas-Webterm-Client', '1');
  return globalThis.fetch(input, {...init, headers, mode: 'same-origin', credentials: 'same-origin', redirect: 'error'});
}
