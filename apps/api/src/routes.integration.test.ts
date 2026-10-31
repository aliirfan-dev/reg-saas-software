import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '@rag/database';
import { hashPassword } from '@rag/security';
import { AuthenticationService } from './auth.js';
import { DevelopmentMailAdapter, MembershipService } from './memberships.js';
import { handleApiRequest } from './routes.js';
import { PostgresRateLimiter } from './security.js';

const url = process.env.DATABASE_URL;
const live = url ? describe : describe.skip;
let db: Database;
let handler: (r: Request) => Promise<Response>;
let mail: DevelopmentMailAdapter;
const tenant = '12121212-1212-4121-8121-121212121212',
  other = '13131313-1313-4131-8131-131313131313',
  owner = '14141414-1414-4141-8141-141414141414';
const request = (path: string, init: RequestInit = {}) =>
  new Request(`https://app.example.test${path}`, init);
live('HTTP security integration', () => {
  beforeAll(async () => {
    db = createDatabase(url!);
    await db.query(
      "INSERT INTO tenants (id,name,slug) VALUES ($1,'HTTP','http-test'),($2,'Other','other-test') ON CONFLICT DO NOTHING",
      [tenant, other]
    );
    await db.query(
      "INSERT INTO users (id,email,password_hash,status) VALUES ($1,$2,$3,'active') ON CONFLICT (id) DO UPDATE SET password_hash=EXCLUDED.password_hash,status='active'",
      [owner, 'http-owner@example.invalid', await hashPassword('HTTP secure password')]
    );
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        "INSERT INTO tenant_memberships (tenant_id,user_id,role,status) VALUES (app_tenant_id(),$1,'client_owner','active') ON CONFLICT DO NOTHING",
        [owner]
      )
    );
    mail = new DevelopmentMailAdapter();
    const auth = new AuthenticationService(db);
    const memberships = new MembershipService(db);
    const limiter = new PostgresRateLimiter(db);
    handler = (r) =>
      handleApiRequest(r, {
        auth,
        memberships,
        limiter,
        mail,
        database: db,
        config: { NODE_ENV: 'production', APP_BASE_URL: 'https://trusted.example.test' }
      });
  });
  afterAll(async () => db.close());
  it('rejects unauthorized and enforces CSRF on membership writes', async () => {
    expect(
      (await handler(request(`/v1/tenants/${tenant}/members`, { method: 'GET' }))).status
    ).toBe(401);
    const login = await handler(
      request('/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: 'http-owner@example.invalid',
          password: 'HTTP secure password'
        })
      })
    );
    expect(login.status).toBe(200);
    const cookies = login.headers.get('set-cookie')!;
    const session = cookies.match(/session=([^;]+)/)![1],
      csrf = cookies.match(/csrf=([^;]+)/)![1];
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/members`, {
            method: 'POST',
            headers: {
              cookie: `session=${session}; csrf=${csrf}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({ email: 'member-http@example.invalid', role: 'client_member' })
          })
        )
      ).status
    ).toBe(403);
  });
  it('creates and consumes one-time invitations and blocks cross-tenant requests', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const csrf = 'testcsrf';
    const cookie = `session=${session!.token}; csrf=${csrf}`;
    expect(
      (
        await handler(
          request(`/v1/tenants/${other}/invitations`, {
            method: 'POST',
            headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
            body: JSON.stringify({ email: 'cross@example.invalid', role: 'client_member' })
          })
        )
      ).status
    ).toBe(403);
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/invitations`, {
            method: 'POST',
            headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
            body: JSON.stringify({ email: 'invite-http@example.invalid', role: 'client_member' })
          })
        )
      ).status
    ).toBe(201);
    const token = mail.outbox.at(-1)!.text.split(': ')[1]!;
    expect(
      (
        await handler(
          request('/v1/invitations/accept', {
            method: 'POST',
            body: JSON.stringify({ token, password: 'Invitation secure password' })
          })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await handler(
          request('/v1/invitations/accept', {
            method: 'POST',
            body: JSON.stringify({ token, password: 'Invitation secure password' })
          })
        )
      ).status
    ).toBe(400);
  });
  it('rate limits repeated login attempts', async () => {
    let status = 0;
    for (let i = 0; i < 11; i++)
      status = (
        await handler(
          request('/v1/auth/login', {
            method: 'POST',
            headers: { 'x-forwarded-for': 'rate-test' },
            body: JSON.stringify({ email: 'none@example.invalid', password: 'x' })
          })
        )
      ).status;
    expect(status).toBe(429);
  });
  it('updates, suspends, removes members; logout invalidates sessions; and only allows trusted CORS', async () => {
    const login = await handler(
      request('/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: 'http-owner@example.invalid',
          password: 'HTTP secure password'
        }),
        headers: { origin: 'https://trusted.example.test' }
      })
    );
    expect(login.headers.get('set-cookie')).toContain('HttpOnly; Secure; SameSite=Lax');
    expect(login.headers.get('access-control-allow-origin')).toBe('https://trusted.example.test');
    const cookies = login.headers.get('set-cookie')!,
      session = cookies.match(/session=([^;]+)/)![1],
      csrf = cookies.match(/csrf=([^;]+)/)![1]!,
      headers = {
        cookie: `session=${session}; csrf=${csrf}`,
        'x-csrf-token': csrf,
        'content-type': 'application/json'
      };
    await handler(
      request(`/v1/tenants/${tenant}/members`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email: 'manage-http@example.invalid', role: 'client_member' })
      })
    );
    const row = await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query<{ user_id: string }>(
        "SELECT m.user_id FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE u.email='manage-http@example.invalid'"
      )
    );
    const id = row.rows[0]!.user_id;
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/members/${id}`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ role: 'client_owner' })
          })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/members/${id}`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ suspended: true })
          })
        )
      ).status
    ).toBe(200);
    expect(
      (await handler(request(`/v1/tenants/${tenant}/members/${id}`, { method: 'DELETE', headers })))
        .status
    ).toBe(204);
    expect((await handler(request('/v1/auth/logout', { method: 'POST', headers }))).status).toBe(
      204
    );
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/members`, { headers: { cookie: `session=${session}` } })
        )
      ).status
    ).toBe(401);
    expect(
      (
        await handler(
          request('/v1/auth/login', {
            method: 'POST',
            headers: { origin: 'https://evil.example' },
            body: JSON.stringify({
              email: 'http-owner@example.invalid',
              password: 'HTTP secure password'
            })
          })
        )
      ).headers.get('access-control-allow-origin')
    ).toBeNull();
  });
});
