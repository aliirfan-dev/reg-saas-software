export function tenantFetch(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  const token = document.cookie
    .split('; ')
    .find((item) => item.startsWith('csrf='))
    ?.slice(5);
  if (token) headers.set('x-csrf-token', token);
  return fetch(path, { ...init, headers });
}
