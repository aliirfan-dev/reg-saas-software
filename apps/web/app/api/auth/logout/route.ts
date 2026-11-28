import { trustedAppOrigin } from '../../../../lib/tenant-csrf';
import { NextRequest, NextResponse } from 'next/server';
export async function POST(r: NextRequest) {
  if (r.headers.get('origin') !== trustedAppOrigin(r)) return new Response(null, { status: 403 });
  const up = await fetch(`${process.env.API_BASE_URL}/v1/auth/logout`, {
    method: 'POST',
    headers: {
      cookie: r.headers.get('cookie') ?? '',
      'x-csrf-token': r.cookies.get('csrf')?.value ?? ''
    }
  });
  if (!up.ok) return NextResponse.json({ error: 'LOGOUT_FAILED' }, { status: up.status });
  const res = NextResponse.redirect(new URL('/login', trustedAppOrigin(r)!), 303);
  res.cookies.set('csrf', '', {
    path: '/',
    maxAge: 0,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production'
  });
  for (const cookie of up.headers.getSetCookie()) res.headers.append('set-cookie', cookie);
  return res;
}
