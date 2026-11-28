import { trustedAppOrigin } from '../../../../lib/tenant-csrf';
import { NextRequest, NextResponse } from 'next/server';
export async function POST(r: NextRequest) {
  if (r.headers.get('origin') !== trustedAppOrigin(r)) return new Response(null, { status: 403 });
  const body = await r.json().catch(() => null);
  const upstream = await fetch(`${process.env.API_BASE_URL}/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const response = NextResponse.json(await upstream.json().catch(() => ({ error: 'AUTH_ERROR' })), {
    status: upstream.status
  });
  for (const cookie of upstream.headers.getSetCookie())
    response.headers.append('set-cookie', cookie);
  return response;
}
