import { NextRequest, NextResponse } from 'next/server';
export async function POST(r: NextRequest) {
  const body = await r.json();
  const upstream = await fetch(`${process.env.API_BASE_URL}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const response = NextResponse.json(await upstream.json().catch(() => ({ error: 'AUTH_ERROR' })), {
    status: upstream.status
  });
  const cookie = upstream.headers.get('set-cookie');
  if (cookie) response.headers.set('set-cookie', cookie);
  return response;
}
