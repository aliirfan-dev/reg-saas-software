import { validTenantWrite } from '../../../../../lib/tenant-csrf';
import { NextRequest, NextResponse } from 'next/server';
export async function POST(r: NextRequest, { params }: { params: Promise<{ tenantId: string }> }) {
  if (r.method !== 'GET' && !validTenantWrite(r, r.cookies.get('csrf')?.value))
    return NextResponse.json({ error: 'CSRF_INVALID' }, { status: 403 });
  const id = (await params).tenantId;
  const up = await fetch(`${process.env.API_BASE_URL}/v1/tenants/${id}/chatbots`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: r.headers.get('cookie') ?? '',
      'x-csrf-token': r.headers.get('x-csrf-token') ?? ''
    },
    body: JSON.stringify(await r.json())
  });
  return NextResponse.json(await up.json().catch(() => ({})), { status: up.status });
}
