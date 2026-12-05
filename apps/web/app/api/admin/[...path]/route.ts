import { trustedAppOrigin, validTenantWrite } from '../../../../lib/tenant-csrf';
import { NextRequest, NextResponse } from 'next/server';

async function forward(request: NextRequest, params: Promise<{ path: string[] }>) {
  const { path } = await params;
  if (!validTenantWrite(request, request.cookies.get('csrf')?.value)) {
    const error =
      request.headers.get('origin') === trustedAppOrigin(request)
        ? 'CSRF_INVALID'
        : 'ORIGIN_FORBIDDEN';
    return NextResponse.json({ error }, { status: 403 });
  }
  const headers = new Headers();
  const contentType = request.headers.get('content-type');
  if (
    contentType?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
    path.some((segment) => !/^[a-z0-9-]+$/i.test(segment))
  )
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
  if (contentType) headers.set('content-type', contentType);
  headers.set('cookie', request.headers.get('cookie') ?? '');
  headers.set('x-csrf-token', request.headers.get('x-csrf-token') ?? '');
  const key = request.headers.get('idempotency-key');
  if (key) headers.set('idempotency-key', key);
  const init: RequestInit = { method: request.method, headers };
  if (!['GET', 'HEAD'].includes(request.method)) init.body = await request.arrayBuffer();
  const upstream = await fetch(`${process.env.API_BASE_URL}/v1/admin/${path.join('/')}`, init);
  return new NextResponse(await upstream.arrayBuffer(), {
    status: upstream.status,
    headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' }
  });
}

export const PATCH = (request: NextRequest, context: { params: Promise<{ path: string[] }> }) =>
  forward(request, context.params);
export const POST = PATCH;
