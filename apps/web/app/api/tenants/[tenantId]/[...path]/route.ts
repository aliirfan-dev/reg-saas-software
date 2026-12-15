import { validTenantWrite } from '../../../../../lib/tenant-csrf';
import { NextRequest, NextResponse } from 'next/server';

async function forward(r: NextRequest, params: Promise<{ tenantId: string; path: string[] }>) {
  if (r.method !== 'GET' && !validTenantWrite(r, r.cookies.get('csrf')?.value))
    return NextResponse.json({ error: 'CSRF_INVALID' }, { status: 403 });
  const { tenantId, path } = await params;
  if ([tenantId, ...path].some((segment) => !/^[a-z0-9-]+$/i.test(segment)))
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
  const headers = new Headers();
  const contentType = r.headers.get('content-type');
  if (contentType) headers.set('content-type', contentType);
  headers.set('cookie', r.headers.get('cookie') ?? '');
  headers.set('x-csrf-token', r.headers.get('x-csrf-token') ?? '');
  const method = r.method;
  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers,
    cache: 'no-store',
    signal: r.signal
  };
  if (
    ['POST', 'PATCH'].includes(method) &&
    (path.join('/') === 'memories' ||
      /^memories\/[a-z0-9-]+$/i.test(path.join('/')) ||
      /^workflows\/(save|access|run|manage|batch)$/i.test(path.join('/')) ||
      /^chatbots\/[a-z0-9-]+\/revisions(?:\/draft)?$/i.test(path.join('/')))
  ) {
    const body = await r.text();
    if (new TextEncoder().encode(body).byteLength > 16384)
      return NextResponse.json({ error: 'REQUEST_TOO_LARGE' }, { status: 413 });
    init.body = body;
  } else if (method === 'POST' && path.join('/') === 'mcp/revoke') {
    const body = await r.text();
    if (new TextEncoder().encode(body).byteLength > 8192)
      return NextResponse.json({ error: 'REQUEST_TOO_LARGE' }, { status: 413 });
    init.body = body;
  } else if (r.body && !['GET', 'HEAD'].includes(method)) {
    init.body = r.body;
    init.duplex = 'half';
  }
  const upstream = await fetch(
    `${process.env.API_BASE_URL}/v1/tenants/${tenantId}/${path.join('/')}${r.nextUrl.search}`,
    init
  );
  return new NextResponse(upstream.body, {
    status: upstream.status,
    headers: {
      ...(upstream.headers.has('x-request-id')
        ? { 'x-request-id': upstream.headers.get('x-request-id')! }
        : {}),
      'cache-control': 'private, no-store',
      'content-type': upstream.headers.get('content-type') ?? 'application/json'
    }
  });
}

export const GET = (r: NextRequest, c: { params: Promise<{ tenantId: string; path: string[] }> }) =>
  forward(r, c.params);
export const POST = (
  r: NextRequest,
  c: { params: Promise<{ tenantId: string; path: string[] }> }
) => forward(r, c.params);
export const PATCH = (
  r: NextRequest,
  c: { params: Promise<{ tenantId: string; path: string[] }> }
) => forward(r, c.params);
export const DELETE = (
  r: NextRequest,
  c: { params: Promise<{ tenantId: string; path: string[] }> }
) => forward(r, c.params);
