import { validTenantWrite } from '../../../../../../lib/tenant-csrf';
import { NextRequest, NextResponse } from 'next/server';
async function forward(
  r: NextRequest,
  method: string,
  params: Promise<{ tenantId: string; botId: string }>
) {
  if (r.method !== 'GET' && !validTenantWrite(r, r.cookies.get('csrf')?.value))
    return NextResponse.json({ error: 'CSRF_INVALID' }, { status: 403 });
  const p = await params;
  const init: RequestInit = {
    method,
    headers: {
      'content-type': 'application/json',
      cookie: r.headers.get('cookie') ?? '',
      'x-csrf-token': r.headers.get('x-csrf-token') ?? ''
    }
  };
  if (method !== 'DELETE') init.body = JSON.stringify(await r.json());
  const up = await fetch(
    `${process.env.API_BASE_URL}/v1/tenants/${p.tenantId}/chatbots/${p.botId}`,
    init
  );
  return new NextResponse(method === 'DELETE' ? null : await up.text(), {
    status: up.status,
    headers: { 'content-type': 'application/json' }
  });
}
export const PATCH = (
  r: NextRequest,
  c: { params: Promise<{ tenantId: string; botId: string }> }
) => forward(r, 'PATCH', c.params);
export const DELETE = (
  r: NextRequest,
  c: { params: Promise<{ tenantId: string; botId: string }> }
) => forward(r, 'DELETE', c.params);
