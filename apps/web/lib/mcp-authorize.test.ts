import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server.js';
import { POST } from '../app/api/mcp/oauth/authorize/route.js';
import { POST as postTenantMcp } from '../app/api/tenants/[tenantId]/[...path]/route.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MCP authorization BFF', () => {
  it('forwards the complete consent form and browser security headers', async () => {
    process.env.API_BASE_URL = 'https://api.example.test';
    const upstream = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 303,
        headers: {
          location: 'https://client.example/callback?state=opaque&code=opaque',
          'content-security-policy': "default-src 'none'"
        }
      })
    );
    vi.stubGlobal('fetch', upstream);
    const form = new URLSearchParams({
      csrf: 'opaque-csrf',
      tenant_id: 'tenant-id',
      decision: 'approve'
    });
    const request = new NextRequest(
      'https://console.example.test/api/mcp/oauth/authorize?state=opaque',
      {
        method: 'POST',
        headers: {
          cookie: 'session=opaque-session; csrf=opaque-csrf',
          origin: 'https://console.example.test',
          'content-type': 'application/x-www-form-urlencoded'
        },
        body: form.toString()
      }
    );

    const response = await POST(request);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      'https://client.example/callback?state=opaque&code=opaque'
    );
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'");
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.example.test/oauth/authorize?state=opaque');
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      body: form.toString()
    });
    const headers = new Headers(init.headers);
    expect(headers.get('cookie')).toBe('session=opaque-session; csrf=opaque-csrf');
    expect(headers.get('origin')).toBe('https://console.example.test');
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(init).not.toHaveProperty('duplex');
  });

  it('rejects oversized consent bodies before contacting the API', async () => {
    process.env.API_BASE_URL = 'https://api.example.test';
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const request = new NextRequest('https://console.example.test/api/mcp/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'x='.padEnd(8194, 'x')
    });

    const response = await POST(request);
    expect(response.status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('forwards MCP disconnect JSON intact through the tenant proxy', async () => {
    process.env.API_BASE_URL = 'https://api.example.test';
    process.env.APP_BASE_URL = 'https://console.example.test';
    const upstream = vi.fn().mockResolvedValue(Response.json({ revoked: true }));
    vi.stubGlobal('fetch', upstream);
    const body = JSON.stringify({ id: '11111111-1111-4111-8111-111111111111' });
    const request = new NextRequest(
      'https://console.example.test/api/tenants/22222222-2222-4222-8222-222222222222/mcp/revoke',
      {
        method: 'POST',
        headers: {
          cookie: 'session=opaque-session; csrf=csrf-value',
          origin: 'https://console.example.test',
          'x-csrf-token': 'csrf-value',
          'content-type': 'application/json'
        },
        body
      }
    );

    const response = await postTenantMcp(request, {
      params: Promise.resolve({
        tenantId: '22222222-2222-4222-8222-222222222222',
        path: ['mcp', 'revoke']
      })
    });
    expect(response.status).toBe(200);
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe(
      'https://api.example.test/v1/tenants/22222222-2222-4222-8222-222222222222/mcp/revoke'
    );
    expect(init.body).toBe(body);
    expect(init.headers).toBeInstanceOf(Headers);
    expect(new Headers(init.headers).get('x-csrf-token')).toBe('csrf-value');
    expect(init).not.toHaveProperty('duplex');
  });
});
