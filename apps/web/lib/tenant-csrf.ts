export function validTenantWrite(request: Request, cookieToken: string | undefined) {
  const origin = trustedAppOrigin(request);
  return (
    request.headers.get('origin') === origin &&
    !!cookieToken &&
    request.headers.get('x-csrf-token') === cookieToken
  );
}
export function trustedAppOrigin(request: Request) {
  return (
    process.env.APP_BASE_URL ??
    (process.env.NODE_ENV === 'production' ? undefined : new URL(request.url).origin)
  );
}
