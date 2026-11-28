import { validTenantWrite } from '../../../../lib/tenant-csrf';
import { NextRequest, NextResponse } from 'next/server';
export async function POST(request: NextRequest) {
  if (
    request.cookies.has('session') &&
    !validTenantWrite(request, request.cookies.get('csrf')?.value)
  )
    return NextResponse.json({ error: 'CSRF_INVALID' }, { status: 403 });
  const upstream = await fetch(`${process.env.API_BASE_URL}/v1/invitations/accept`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: request.headers.get('cookie') ?? '',
      'x-csrf-token': request.headers.get('x-csrf-token') ?? ''
    },
    body: await request.text()
  });
  return new NextResponse(await upstream.arrayBuffer(), {
    status: upstream.status,
    headers: { 'content-type': 'application/json' }
  });
}
