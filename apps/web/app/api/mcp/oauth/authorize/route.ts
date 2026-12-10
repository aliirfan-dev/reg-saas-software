import { NextRequest, NextResponse } from 'next/server';

async function forward(request: NextRequest) {
  const headers = new Headers();
  for (const key of ['cookie', 'content-type', 'origin']) {
    const value = request.headers.get(key);
    if (value) headers.set(key, value);
  }
  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: 'manual',
    cache: 'no-store',
    signal: request.signal
  };
  if (request.method === 'POST') {
    // The consent form is tiny and single-use. Buffer it at the BFF boundary;
    // streaming a NextRequest body into fetch can lose the form fields on the
    // upstream authorization request, causing CSRF validation to fail.
    const body = await request.text();
    if (new TextEncoder().encode(body).byteLength > 8192)
      return NextResponse.json({ error: 'REQUEST_TOO_LARGE' }, { status: 413 });
    init.body = body;
  }
  const response = await fetch(
    `${process.env.API_BASE_URL}/oauth/authorize${request.nextUrl.search}`,
    init
  );
  return new NextResponse(response.body, {
    status: response.status,
    headers: {
      'content-type': response.headers.get('content-type') ?? 'application/json',
      'cache-control': 'no-store',
      ...Object.fromEntries(
        [
          'location',
          'set-cookie',
          'content-security-policy',
          'referrer-policy',
          'x-content-type-options',
          'x-frame-options',
          'permissions-policy'
        ].flatMap((name) =>
          response.headers.get(name) ? [[name, response.headers.get(name)!]] : []
        )
      )
    }
  });
}
export const GET = forward;
export const POST = forward;
