import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, type Database } from '@rag/database';
import { hashPassword, hashToken } from '@rag/security';
import { RagService } from './rag-service.js';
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
  owner = '14141414-1414-4141-8141-141414141414',
  publicBot = '15151515-1515-4151-8151-151515151515',
  publicId = '16161616-1616-4161-8161-161616161616';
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
      Promise.all([
        c.query(
          "INSERT INTO tenant_memberships (tenant_id,user_id,role,status) VALUES (app_tenant_id(),$1,'client_owner','active') ON CONFLICT DO NOTHING",
          [owner]
        ),
        c.query(
          "INSERT INTO chatbots (id,tenant_id,public_id,name,is_active,allowed_domains) VALUES ($1,app_tenant_id(),$2,'Public HTTP Bot',true,$3) ON CONFLICT (id) DO UPDATE SET is_active=true,allowed_domains=EXCLUDED.allowed_domains",
          [publicBot, publicId, JSON.stringify(['https://customer.example'])]
        )
      ])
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
  it('applies playground authentication, tenant scope, CSRF, bounded text and rate limits to dictated questions', async () => {
    const auth = new AuthenticationService(db),
      session = await auth.login('http-owner@example.invalid', 'HTTP secure password');
    const services = {
      auth,
      memberships: new MembershipService(db),
      limiter: new PostgresRateLimiter(db),
      mail,
      database: db,
      rag: new RagService(db)
    };
    const ip = crypto.randomUUID(),
      headers = {
        cookie: 'session=' + session!.token + '; csrf=voice',
        'x-csrf-token': 'voice',
        'x-forwarded-for': ip
      };
    const send = (id: string, question: unknown, h: HeadersInit = headers, bot = publicBot) =>
      handleApiRequest(
        request('/v1/tenants/' + id + '/chatbots/' + bot + '/playground', {
          method: 'POST',
          headers: h,
          body: JSON.stringify({ question })
        }),
        services
      );
    expect((await send(tenant, 'question', {})).status).toBe(401);
    expect((await send(other, 'question')).status).toBe(403);
    expect(
      await (await send(tenant, 'question', { ...headers, 'x-csrf-token': 'invalid' })).json()
    ).toEqual({ error: 'CSRF_INVALID' });
    expect((await send(tenant, 'question', headers, crypto.randomUUID())).status).toBe(404);
    for (const value of [null, 42, '  ', 'x'.repeat(4001)])
      expect((await send(tenant, value)).status).toBe(400);
    for (let i = 5; i < 20; i++) expect((await send(tenant, '')).status).toBe(400);
    const limited = await send(tenant, 'valid transcript');
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'RATE_LIMITED' });
  });
  it('treats malformed session cookies as unauthenticated', async () => {
    expect((await handler(request('/v1/me', { headers: { cookie: 'session=%' } }))).status).toBe(
      401
    );
  });
  it('rejects malformed public inputs and preserves separate name-only leads', async () => {
    const suffix = crypto.randomUUID();
    const send = (route: string, input: unknown) =>
      handler(
        request('/v1/public/chatbots/' + publicId + '/' + route, {
          method: 'POST',
          headers: { origin: 'https://customer.example', 'x-forwarded-for': suffix },
          body: JSON.stringify(input)
        })
      );
    expect((await send('messages', { question: 17 })).status).toBe(400);
    for (const fields of [
      { email: 17 },
      { name: {} },
      { conversationId: 'invalid', name: 'test' }
    ]) {
      expect((await send('leads', { consent: true, ...fields })).status).toBe(400);
    }
    const names = ['First ' + suffix, 'Second ' + suffix];
    try {
      const submit = (name: string) => send('leads', { name, consent: true });
      expect(
        (await Promise.all([submit(names[0]!), submit(names[0]!)])).map((r) => r.status).sort()
      ).toEqual([201, 409]);
      expect((await submit(names[1]!)).status).toBe(201);
      await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
        expect(
          (await c.query('SELECT id FROM leads WHERE name=ANY($1::text[])', [names])).rows
        ).toHaveLength(2);
      });
    } finally {
      await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
        c.query('DELETE FROM leads WHERE name=ANY($1::text[])', [names])
      );
    }
  });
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
    expect(login.headers.getSetCookie()).toHaveLength(2);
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
  it('delivers the reset token only through mail and keeps the response generic', async () => {
    const payload = (email: string) =>
      handler(
        request('/v1/auth/password-reset/request', {
          method: 'POST',
          headers: { 'x-forwarded-for': crypto.randomUUID() },
          body: JSON.stringify({ email })
        })
      );
    const existing = await payload('http-owner@example.invalid');
    const absent = await payload(crypto.randomUUID() + '@example.invalid');
    expect([existing.status, absent.status]).toEqual([202, 202]);
    expect(await existing.json()).toEqual(await absent.json());
    await vi.waitFor(() => expect(mail.outbox.at(-1)?.subject).toBe('Reset your password'));
  });
  it('requires the invited active identity and preserves the global password and single use', async () => {
    const email = crypto.randomUUID() + '@example.invalid',
      password = 'Original invitation test password';
    const uid = crypto.randomUUID(),
      invite = crypto.randomUUID(),
      hash = await hashPassword(password);
    await db.query('INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)', [
      uid,
      email,
      hash
    ]);
    await db.withTenantScope({ tenantId: other, userId: owner }, (c) =>
      c.query(
        "INSERT INTO invitations(tenant_id,email,role,token_hash,expires_at,invited_by) VALUES(app_tenant_id(),$1,'client_member',$2,now()+interval '1 hour',$3)",
        [email, hashToken(invite), owner]
      )
    );
    const auth = new AuthenticationService(db),
      recipient = await auth.login(email, password),
      outsider = await auth.login('http-owner@example.invalid', 'HTTP secure password');
    const accept = (session?: string) =>
      handler(
        request('/v1/invitations/accept', {
          method: 'POST',
          headers: {
            'x-forwarded-for': crypto.randomUUID(),
            ...(session
              ? { cookie: 'session=' + session + '; csrf=proof', 'x-csrf-token': 'proof' }
              : {})
          },
          body: JSON.stringify({ token: invite, password: 'Unrelated new password' })
        })
      );
    expect((await accept()).status).toBe(400);
    expect((await accept(outsider!.token)).status).toBe(400);
    await db.query("UPDATE users SET status='suspended' WHERE id=$1", [uid]);
    expect((await accept(recipient!.token)).status).toBe(403);
    expect((await accept()).status).toBe(400);
    const saved = await db.query('SELECT status,password_hash FROM users WHERE id=$1', [uid]);
    expect(saved.rows[0]?.status).toBe('suspended');
    expect(saved.rows[0]?.password_hash === hash).toBe(true);
    await db.query("UPDATE users SET status='active' WHERE id=$1", [uid]);
    expect((await accept(recipient!.token)).status).toBe(200);
    expect((await accept(recipient!.token)).status).toBe(400);
    expect((await auth.principal(recipient!.token))?.memberships.get(other)).toBe('client_member');
    expect(await auth.login(email, password)).toBeTruthy();
  });
  it('restricts provider writes by tenant and role and requires rotation on destination changes', async () => {
    const auth = new AuthenticationService(db),
      uid = crypto.randomUUID(),
      email = uid + '@example.invalid';
    await db.query('INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)', [
      uid,
      email,
      await hashPassword('Member test password')
    ]);
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES(app_tenant_id(),$1,'client_member')",
        [uid]
      )
    );
    const member = (await auth.login(email, 'Member test password'))!.token,
      admin = (await auth.login('http-owner@example.invalid', 'HTTP secure password'))!.token;
    const call = (session: string, id: string, path: string, method: string, data: unknown) =>
      handler(
        request('/v1/tenants/' + id + '/providers' + path, {
          method,
          headers: {
            cookie: 'session=' + session + '; csrf=proof',
            'x-csrf-token': 'proof',
            'x-forwarded-for': crypto.randomUUID()
          },
          body: JSON.stringify(data)
        })
      );
    const a = 'https://primary.example/v1',
      b = 'https://secondary.example/v1';
    vi.stubEnv('PROVIDER_ALLOWED_BASE_URLS', [a, b].join(','));
    try {
      const config = {
        kind: 'chat',
        provider: 'openai-compatible',
        model: 'fixture',
        secret: crypto.randomUUID(),
        baseUrl: a
      };
      expect((await call(admin, other, '', 'POST', config)).status).toBe(403);
      expect((await call(member, tenant, '', 'POST', config)).status).toBe(403);
      expect((await call(member, tenant, '/test', 'POST', config)).status).toBe(403);
      const created = await call(admin, tenant, '', 'POST', config);
      expect(created.status).toBe(201);
      const id = (await created.json()).id,
        path = '/' + id;
      const stored = () =>
        db.withTenantScope(
          { tenantId: tenant, userId: owner },
          async (c) =>
            (
              await c.query(
                'SELECT encrypted_secret,configuration FROM provider_credentials WHERE id=$1',
                [id]
              )
            ).rows[0]!
        );
      const original = await stored();
      expect((await call(member, tenant, path, 'PATCH', { model: 'x', baseUrl: b })).status).toBe(
        403
      );
      expect((await call(member, tenant, path, 'DELETE', {})).status).toBe(403);
      expect((await call(admin, tenant, path, 'PATCH', { model: 'x', baseUrl: b })).status).toBe(
        422
      );
      expect((await stored()).encrypted_secret.equals(original.encrypted_secret)).toBe(true);
      expect((await stored()).configuration.baseUrl).toBe(a);
      expect(
        (
          await call(admin, tenant, path, 'PATCH', {
            model: 'x',
            baseUrl: b,
            secret: crypto.randomUUID()
          })
        ).status
      ).toBe(200);
      expect((await stored()).configuration.baseUrl).toBe(b);
      expect((await stored()).encrypted_secret.equals(original.encrypted_secret)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('withdraws public configuration, messages, leads and preflight immediately on suspension', async () => {
    const id = crypto.randomUUID(),
      pub = crypto.randomUUID();
    await db.query('INSERT INTO tenants(id,name,slug) VALUES($1::uuid,$2,$1::uuid::text)', [
      id,
      'Widget security test'
    ]);
    await db.withTenantScope({ tenantId: id, userId: owner }, (c) =>
      c.query(
        "INSERT INTO chatbots(tenant_id,public_id,name,is_active,allowed_domains) VALUES(app_tenant_id(),$1,'Suspension test',true,$2)",
        [pub, JSON.stringify(['https://customer.example'])]
      )
    );
    const call = (path: string, method: string) =>
      handler(
        request('/v1/public/chatbots/' + pub + path, {
          method,
          headers: { origin: 'https://customer.example' }
        })
      );
    expect((await call('', 'GET')).status).toBe(200);
    await db.query("UPDATE tenants SET status='suspended' WHERE id=$1", [id]);
    for (const [path, method] of [
      ['', 'GET'],
      ['/messages', 'POST'],
      ['/leads', 'POST']
    ] as const)
      expect((await call(path, method)).status).toBe(404);
    expect((await call('/messages', 'OPTIONS')).status).toBe(403);
  });
  it('allows widget CORS only for an allowed origin', async () => {
    const allowed = await handler(
      request(`/v1/public/chatbots/${publicId}`, {
        headers: { origin: 'https://customer.example' }
      })
    );
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://customer.example');
    expect((await allowed.json()).publicId).toBe(publicId);
    for (const path of ['messages', 'leads']) {
      const preflight = await handler(
        request(`/v1/public/chatbots/${publicId}/${path}`, {
          method: 'OPTIONS',
          headers: { origin: 'https://customer.example' }
        })
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-methods')).toBe('GET,POST');
    }
    expect(
      (
        await handler(
          request(`/v1/public/chatbots/${publicId}`, {
            headers: { origin: 'https://attacker.example' }
          })
        )
      ).status
    ).toBe(403);
  });
  it('persists only valid exact widget origins through the tenant-scoped bot API', async () => {
    const login = await handler(
      request('/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'http-owner@example.invalid',
          password: 'HTTP secure password'
        })
      })
    );
    const cookies = login.headers.get('set-cookie')!;
    const session = cookies.match(/session=([^;]+)/)![1];
    const csrf = cookies.match(/csrf=([^;]+)/)![1]!;
    const updated = await handler(
      request(`/v1/tenants/${tenant}/chatbots/${publicBot}`, {
        method: 'PATCH',
        headers: {
          cookie: `session=${session}; csrf=${csrf}`,
          'x-csrf-token': csrf,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          allowedDomains: ['https://customer.example', 'http://localhost:3000']
        })
      })
    );
    expect(updated.status).toBe(200);
    expect((await updated.json()).allowed_domains).toEqual([
      'https://customer.example',
      'http://localhost:3000'
    ]);
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/chatbots/${publicBot}`, {
            method: 'PATCH',
            headers: {
              cookie: `session=${session}; csrf=${csrf}`,
              'x-csrf-token': csrf,
              'content-type': 'application/json'
            },
            body: JSON.stringify({ allowedDomains: ['customer.example'] })
          })
        )
      ).status
    ).toBe(400);
  });
  it('lists only tenant-scoped persisted conversations and their messages', async () => {
    const conversation = await db.withTenantScope(
      { tenantId: tenant, userId: owner },
      async (c) => {
        const created = await c.query<{ id: string }>(
          'INSERT INTO conversations (tenant_id,chatbot_id) VALUES (app_tenant_id(),$1) RETURNING id',
          [publicBot]
        );
        await c.query(
          "INSERT INTO messages (tenant_id,conversation_id,role,content) VALUES (app_tenant_id(),$1,'user','tenant-only conversation')",
          [created.rows[0]!.id]
        );
        return created.rows[0]!.id;
      }
    );
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const cookie = `session=${session!.token}`;
    const listed = await handler(
      request(`/v1/tenants/${tenant}/conversations?q=tenant-only`, { headers: { cookie } })
    );
    expect(listed.status).toBe(200);
    expect((await listed.json())[0].id).toBe(conversation);
    const detail = await handler(
      request(`/v1/tenants/${tenant}/conversations/${conversation}`, { headers: { cookie } })
    );
    expect(detail.status).toBe(200);
    expect((await detail.json()).messages[0].content).toBe('tenant-only conversation');
    expect(
      (await handler(request(`/v1/tenants/${other}/conversations`, { headers: { cookie } }))).status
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
            body: JSON.stringify({
              email: crypto.randomUUID() + '@example.invalid',
              role: 'client_member'
            })
          })
        )
      ).status
    ).toBe(201);
    const token = mail.outbox.at(-1)!.text.match(/#token=([\w-]+)/)![1]!;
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
  it('requires explicit lead consent and isolates the resulting tenant lead', async () => {
    const email = crypto.randomUUID() + '@example.invalid';
    const submit = (consent: unknown) =>
      handler(
        request('/v1/public/chatbots/' + publicId + '/leads', {
          method: 'POST',
          headers: { origin: 'https://customer.example', 'x-forwarded-for': email },
          body: JSON.stringify({ email, consent })
        })
      );
    for (const consent of [undefined, false, 'false'])
      expect((await submit(consent)).status).toBe(400);
    expect((await submit(true)).status).toBe(201);
    expect((await submit(true)).status).toBe(409);
    const rows = (tenantId: string) =>
      db.withTenantScope({ tenantId, userId: owner }, (c) =>
        c.query('SELECT chatbot_id,consented_at FROM leads WHERE email=$1', [email])
      );
    expect((await rows(tenant)).rows).toEqual([
      { chatbot_id: publicBot, consented_at: expect.any(Date) }
    ]);
    expect((await rows(other)).rows).toHaveLength(0);
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query('DELETE FROM leads WHERE email=$1', [email])
    );
  });
  it('creates, assigns and resolves a handoff within its workspace', async () => {
    const conversation = await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        'INSERT INTO conversations(tenant_id,chatbot_id) VALUES(app_tenant_id(),$1) RETURNING id',
        [publicBot]
      )
    );
    const conversationId = conversation.rows[0]!.id;
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const headers = {
      cookie: 'session=' + session!.token + '; csrf=handoff',
      'x-csrf-token': 'handoff',
      'x-forwarded-for': conversationId
    };
    const path = '/v1/tenants/' + tenant + '/handoffs';
    const created = await handler(
      request(path, { method: 'POST', headers, body: JSON.stringify({ conversationId }) })
    );
    expect(created.status).toBe(201);
    const id = (await created.json()).id;
    const change = (assignedTo: string, status: string) =>
      handler(
        request(path + '/' + id, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ assignedTo, status, notes: 'Fixture note' })
        })
      );
    expect((await change(crypto.randomUUID(), 'assigned')).status).toBe(404);
    expect(await (await change(owner, 'assigned')).json()).toMatchObject({
      assigned_to: owner,
      status: 'assigned'
    });
    expect(await (await change(owner, 'resolved')).json()).toMatchObject({
      status: 'resolved',
      resolved_at: expect.any(String),
      internal_notes: 'Fixture note'
    });
    expect((await handler(request('/v1/tenants/' + other + '/handoffs', { headers }))).status).toBe(
      403
    );
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query('DELETE FROM conversations WHERE id=$1', [conversationId])
    );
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
