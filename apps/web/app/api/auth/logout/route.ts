import { NextRequest, NextResponse } from 'next/server';
export async function POST(r: NextRequest) {
  const up = await fetch(`${process.env.API_BASE_URL}/v1/auth/logout`, {
    method: 'POST',
    headers: {
      cookie: r.headers.get('cookie') ?? '',
      'x-csrf-token': r.cookies.get('csrf')?.value ?? ''
    }
  });
  const res = NextResponse.redirect(new URL('/login', r.url));
  const c = up.headers.get('set-cookie');
  if (c) res.headers.set('set-cookie', c);
  return res;
}
