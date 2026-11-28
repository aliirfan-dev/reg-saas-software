import { NextResponse, type NextRequest } from 'next/server';

export function proxy(request: NextRequest) {
  if (
    !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
    process.env.NODE_ENV === 'production' &&
    (!process.env.APP_BASE_URL || request.headers.get('origin') !== process.env.APP_BASE_URL)
  )
    return NextResponse.json({ error: 'ORIGIN_FORBIDDEN' }, { status: 403 });
  return NextResponse.next();
}
export const config = { matcher: '/api/:path*' };
