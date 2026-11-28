import { POST as logout } from '../app/api/auth/logout/route';
import { POST as adminPost } from '../app/api/admin/[...path]/route';
import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server.js';
import { GET, POST } from '../app/api/tenants/[tenantId]/[...path]/route';
describe('tenant write proxy', () => {
  it('preserves collection filters and rejects invalid upstream path segments', async () => {
    vi.stubEnv('API_BASE_URL', 'https://api.example');
    const upstream = vi.fn().mockResolvedValue(Response.json([]));
    vi.stubGlobal('fetch', upstream);
    const request = new NextRequest('https://app.example/api/tenants/t/leads?q=two%20words&page=2');
    try {
      expect(
        (await GET(request, { params: Promise.resolve({ tenantId: 't', path: ['..'] }) })).status
      ).toBe(400);
      expect(upstream).not.toHaveBeenCalled();
      expect(
        (await GET(request, { params: Promise.resolve({ tenantId: 't', path: ['leads'] }) })).status
      ).toBe(200);
      expect(upstream.mock.calls[0]![0]).toBe(
        'https://api.example/v1/tenants/t/leads?q=two%20words&page=2'
      );
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
  it('forwards only matching browser origin and explicit matching token', async () => {
    vi.stubEnv('APP_BASE_URL', 'https://app.example');
    vi.stubEnv('API_BASE_URL', 'https://api.example');
    const upstream = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', upstream);
    const call = (origin: string, token: string) =>
      POST(
        new NextRequest('https://app.example/api/tenants/t/members', {
          method: 'POST',
          headers: { origin, cookie: 'csrf=proof', 'x-csrf-token': token },
          body: '{}'
        }),
        { params: Promise.resolve({ tenantId: 't', path: ['members'] }) }
      );
    try {
      for (const [origin, token] of [
        ['https://other.example', 'proof'],
        ['https://app.example', ''],
        ['https://app.example', 'wrong']
      ] as const)
        expect((await call(origin, token)).status).toBe(403);
      expect(upstream).not.toHaveBeenCalled();
      expect((await call('https://app.example', 'proof')).status).toBe(200);
      expect(upstream.mock.calls[0]![1].headers.get('x-csrf-token')).toBe('proof');
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});

it('checks admin writes against the canonical external origin even behind a private listener', async () => {
  vi.stubEnv('APP_BASE_URL', 'https://console.example.invalid');
  vi.stubEnv('API_BASE_URL', 'https://api.example.invalid');
  const upstream = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal('fetch', upstream);
  try {
    const submit = (origin: string, proof: string) =>
      adminPost(
        new NextRequest('http://127.0.0.1:3000/api/admin/plans', {
          method: 'POST',
          headers: {
            origin,
            'x-csrf-token': proof,
            cookie: 'csrf=proof',
            'content-type': 'application/json'
          },
          body: '{}'
        }),
        { params: Promise.resolve({ path: ['plans'] }) }
      );
    expect((await submit('http://127.0.0.1:3000', 'proof')).status).toBe(403);
    expect((await submit('https://console.example.invalid', 'wrong')).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    expect((await submit('https://console.example.invalid', 'proof')).status).toBe(200);
    expect(upstream.mock.calls[0]![1].headers.get('x-csrf-token')).toBe('proof');
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

it('expires both cookies and redirects to the canonical HTTPS origin at logout', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('APP_BASE_URL', 'https://app.example');
  vi.stubEnv('API_BASE_URL', 'https://api.example');
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(null, {
        status: 204,
        headers: { 'set-cookie': 'session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' }
      })
    )
  );
  try {
    const response = await logout(
      new NextRequest('http://127.0.0.1/api/auth/logout', {
        method: 'POST',
        headers: { origin: 'https://app.example', cookie: 'csrf=proof; session=fixture' }
      })
    );
    expect(response.headers.get('location')).toBe('https://app.example/login');
    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    for (const name of ['csrf', 'session']) {
      const cookie = cookies.find((c) => c.startsWith(name + '='));
      expect(cookie).toContain('Max-Age=0');
      expect(cookie).toContain('Secure');
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
