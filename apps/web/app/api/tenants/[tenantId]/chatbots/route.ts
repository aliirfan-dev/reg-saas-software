import { NextRequest, NextResponse } from 'next/server';
export async function POST(r: NextRequest, { params }: { params: Promise<{ tenantId: string }> }) {
  const id = (await params).tenantId;
  const up = await fetch(`${process.env.API_BASE_URL}/v1/tenants/${id}/chatbots`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: r.headers.get('cookie') ?? '',
      'x-csrf-token': r.cookies.get('csrf')?.value ?? ''
    },
    body: JSON.stringify(await r.json())
  });
  return NextResponse.json(await up.json().catch(() => ({})), { status: up.status });
}
