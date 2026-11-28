import { NextRequest, NextResponse } from 'next/server';
export async function POST(request: NextRequest) {
  const upstream = await fetch(`${process.env.API_BASE_URL}/v1/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: await request.text()
  });
  return new NextResponse(await upstream.arrayBuffer(), {
    status: upstream.status,
    headers: { 'content-type': 'application/json' }
  });
}
