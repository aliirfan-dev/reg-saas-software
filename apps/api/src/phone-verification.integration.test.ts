import { afterAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createDatabase } from '@rag/database';
import { AuthenticationService } from './auth.js';
import { PostgresRateLimiter } from './security.js';
import { DevelopmentMailAdapter, MembershipService } from './memberships.js';
import { handleApiRequest } from './routes.js';
import type { MobileDelivery } from './phone-verification.js';
if (!process.env.DATABASE_URL) throw Error('Requires disposable PostgreSQL');
const db = createDatabase(process.env.DATABASE_URL);
afterAll(() => db.close());

async function setup() {
  const auth = new AuthenticationService(db);
  const email = randomUUID() + '@example.invalid',
    password = randomUUID();
  const session = (await auth.register(email, password, 'Phone check'))!;
  const who = (await auth.principal(session.token))!;
  const tenantId = [...who.memberships.keys()][0]!;
  const scope = { tenantId, userId: who.userId };
  let last = '',
    fail = false;
  const mobile: MobileDelivery = {
    async sendChallenge(m) {
      last = m.code;
      if (fail) throw Error('undelivered');
      expect(m.destination).toBe('+12025550101');
    }
  };
  const mail = new DevelopmentMailAdapter();
  const services = {
    database: db,
    limiter: new PostgresRateLimiter(db),
    auth,
    memberships: new MembershipService(db),
    mobile,
    mail,
    config: { NODE_ENV: 'test' as const, APP_BASE_URL: 'https://app.invalid' }
  };
  const post = (
    op: string,
    input: unknown,
    token = session.token,
    tenant = tenantId,
    csrf = 'proof',
    kind = 'phone'
  ) =>
    handleApiRequest(
      new Request('https://app.invalid/v1/tenants/' + tenant + '/' + kind + '-verification/' + op, {
        method: 'POST',
        headers: { cookie: 'session=' + token + '; csrf=proof', 'x-csrf-token': csrf },
        body: JSON.stringify(input)
      }),
      services
    );
  await db.withTenantScope(scope, (c) =>
    c.query(
      "INSERT INTO customer_profiles(tenant_id,business_name,time_zone,contact_phone) VALUES(app_tenant_id(),'Example','UTC','+12025550101')"
    )
  );
  return {
    activity: (page: string, tenant = tenantId) =>
      handleApiRequest(
        new Request(
          'https://app.invalid/v1/tenants/' + tenant + '/workspace-activity?page=' + page,
          { headers: { cookie: 'session=' + session.token } }
        ),
        services
      ),
    post,
    scope,
    code: () => last,
    offline: () => {
      fail = true;
    },
    second: async () => (await auth.login(email, password))!.token,
    mail
  };
}
const consent = { revision: 1, consent: true };
it('paginates owner history while excluding foreign records, private events and metadata', async () => {
  const f = await setup();
  await db.withTenantScope(f.scope, async (c) => {
    await c.query(
      "INSERT INTO audit_logs(tenant_id,action,target_type,metadata) SELECT app_tenant_id(),'support.opened','ticket',jsonb_build_object('private','sensitive') FROM generate_series(1,20)"
    );
    await c.query(
      "INSERT INTO audit_logs(tenant_id,action,target_type) VALUES(app_tenant_id(),'memory.created','memory')"
    );
  });
  expect((await f.activity('1', randomUUID())).status).toBe(403);
  expect((await f.activity('-1')).status).toBe(400);
  const first = await (await f.activity('1')).json();
  expect(first.items).toHaveLength(20);
  expect(first.hasNext).toBe(true);
  expect(JSON.stringify(first)).not.toMatch(/sensitive|memory|target_id|actor_user_id/);
  const last = await (await f.activity('2')).json();
  expect(last.items).toEqual([{ event: 'workspace.registered', at: expect.any(String) }]);
  expect(last.hasNext).toBe(false);
});
it('binds SMS delivery to stored profile, tenant, consent, session and one concurrent winner', async () => {
  const f = await setup();
  expect((await f.post('request', consent, undefined, randomUUID())).status).toBe(403);
  expect((await f.post('request', consent, undefined, undefined, 'bad')).status).toBe(403);
  expect((await f.post('request', { revision: 1 })).status).toBe(400);
  expect((await f.post('request', { ...consent, destination: '+12025550102' })).status).toBe(400);
  expect(f.code()).toBe('');
  expect(await (await f.post('request', consent)).json()).toEqual({ status: 'sent' });
  const proof = { code: f.code() };
  expect(proof.code).toMatch(/^\d{6}$/);
  expect((await f.post('confirm', proof, await f.second())).status).toBe(400);
  const tries = await Promise.all([f.post('confirm', proof), f.post('confirm', proof)]);
  expect(tries.map((x) => x.status).sort()).toEqual([200, 400]);
  expect((await f.post('request', consent)).status).toBe(429);
  await db.withTenantScope(f.scope, async (c) => {
    const row = (await c.query('SELECT code_hash,verified_at FROM workspace_phone_verification'))
      .rows[0]!;
    expect(row.code_hash).toBeNull();
    expect(row.verified_at).toBeTruthy();
    const audit = await c.query(
      "SELECT metadata FROM audit_logs WHERE action='workspace.phone_verified'"
    );
    expect(audit.rows).toEqual([{ metadata: {} }]);
  });
});
it('rejects expired, superseded and undelivered SMS challenges', async () => {
  const f = await setup();
  await f.post('request', consent);
  await db.withTenantScope(f.scope, (c) =>
    c.query('UPDATE workspace_phone_verification SET expires_at=now() WHERE user_id=app_user_id()')
  );
  expect((await f.post('confirm', { code: f.code() })).status).toBe(400);
  await f.post('request', consent);
  await db.withTenantScope(f.scope, (c) =>
    c.query('UPDATE customer_profiles SET revision=2 WHERE tenant_id=app_tenant_id()')
  );
  expect((await f.post('confirm', { code: f.code() })).status).toBe(400);
  f.offline();
  expect((await f.post('request', { ...consent, revision: 2 })).status).toBe(503);
  expect((await f.post('confirm', { code: f.code() })).status).toBe(400);
});
it('prevents a second signed-in session from spending the email challenge', async () => {
  const f = await setup();
  expect((await f.post('request', {}, undefined, undefined, 'proof', 'email')).status).toBe(200);
  const proof = { code: f.mail.outbox.at(-1)!.text.match(/\n(\d{6})\n/)![1] };
  expect(
    (await f.post('confirm', proof, await f.second(), undefined, 'proof', 'email')).status
  ).toBe(400);
  expect((await f.post('confirm', proof, undefined, undefined, 'proof', 'email')).status).toBe(200);
});
