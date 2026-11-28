import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@rag/database';
import { hashPassword, hashToken } from '@rag/security';
import { AuthenticationService } from './auth.js';
import { DevelopmentMailAdapter, MembershipService } from './memberships.js';
import { PostgresRateLimiter } from './security.js';
import { handleApiRequest } from './routes.js';

describe('Super Admin tenant directory and audit history', () => {
  const db = createDatabase(process.env.DATABASE_URL!);
  const admin = randomUUID(),
    member = randomUUID(),
    a = randomUUID(),
    b = randomUUID();
  const marker = randomUUID();
  const auth = new AuthenticationService(db);
  const services = {
    auth,
    memberships: new MembershipService(db),
    database: db,
    limiter: new PostgresRateLimiter(db),
    mail: new DevelopmentMailAdapter()
  };
  let adminToken: string, memberToken: string;
  const request = (path: string, token: string) =>
    handleApiRequest(
      new Request('http://localhost/v1/admin/' + path, {
        headers: { cookie: 'session=' + token }
      }),
      services
    );

  beforeAll(async () => {
    const password = randomUUID();
    await db.query(
      'INSERT INTO users(id,email,password_hash,is_super_admin) VALUES ($1,$3,$5,true),($2,$4,$5,false)',
      [
        admin,
        member,
        admin + '@example.invalid',
        member + '@example.invalid',
        await hashPassword(password)
      ]
    );
    adminToken = (await auth.login(admin + '@example.invalid', password))!.token;
    memberToken = (await auth.login(member + '@example.invalid', password))!.token;
    await db.query(
      "INSERT INTO tenants(id,name,slug,status) VALUES ($1,$3,$4,'active'),($2,$3,$5,'trial')",
      [a, b, marker, a, b]
    );
    await db.withTenantScope({ tenantId: a, userId: member }, async (c) => {
      await c.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES(app_tenant_id(),$1,'client_owner')",
        [member]
      );
      await c.query(
        "INSERT INTO documents(tenant_id,storage_key,filename,mime_type,byte_size) VALUES(app_tenant_id(),'fixture','fixture.txt','text/plain',17),(app_tenant_id(),'pending','upload.txt','text/plain',9)"
      );
      const bot = await c.query<{ id: string }>(
        "INSERT INTO chatbots(tenant_id,name) VALUES(app_tenant_id(),'Directory fixture') RETURNING id"
      );
      await c.query('INSERT INTO conversations(tenant_id,chatbot_id) VALUES(app_tenant_id(),$1)', [
        bot.rows[0]!.id
      ]);
      await c.query(
        "INSERT INTO usage_records(tenant_id,kind,outcome,provider,model,input_tokens,output_tokens) VALUES(app_tenant_id(),'embedding','succeeded','fixture','embed',4,0),(app_tenant_id(),'chat','succeeded','fixture','chat',6,3)"
      );
    });
    for (const tenantId of [a, b])
      await db.withTenantScope({ tenantId, userId: admin }, async (c) => {
        await c.query(
          "INSERT INTO audit_logs(tenant_id,action,target_type,created_at,metadata) VALUES (app_tenant_id(),$1,'tenant','2024-06-15T12:00:00Z',$2),(app_tenant_id(),$1,'tenant','2024-06-16T00:00:00Z',$2)",
          [marker, JSON.stringify({ secret: 'omitted fixture metadata' })]
        );
      });
  });
  afterAll(async () => {
    try {
      for (const tenantId of [a, b])
        await db.withTenantScope({ tenantId, userId: admin }, async (c) => {
          for (const table of [
            'payment_records',
            'invoices',
            'subscriptions',
            'audit_logs',
            'usage_records',
            'conversations',
            'documents',
            'chatbots',
            'tenant_memberships'
          ])
            await c.query('DELETE FROM ' + table + ' WHERE tenant_id=app_tenant_id()');
        });
      await db.query('DELETE FROM tenants WHERE id IN ($1,$2)', [a, b]);
      await db.query('DELETE FROM plans WHERE name=$1', [marker]);
      await db.query('DELETE FROM users WHERE id IN ($1,$2)', [admin, member]);
    } finally {
      await db.close();
    }
  });
  it('searches by tenant name and slug, filters status and pages results in stable order', async () => {
    const first = await request('tenants?q=' + marker + '&pageSize=1', adminToken);
    const second = await request('tenants?q=' + marker + '&pageSize=1&page=2', adminToken);
    expect(first.status).toBe(200);
    expect(first.headers.get('x-has-next')).toBe('true');
    expect(second.headers.get('x-has-next')).toBe('false');
    expect([(await first.json())[0].id, (await second.json())[0].id].sort()).toEqual([a, b].sort());
    expect(
      (await (await request('tenants?q=' + marker + '&status=active', adminToken)).json()).map(
        (r: { id: string }) => r.id
      )
    ).toEqual([a]);
    expect((await (await request('tenants?q=' + b, adminToken)).json())[0].id).toBe(b);
    expect((await request('tenants?page=0', adminToken)).status).toBe(400);
  });
  it('counts recorded activity only inside the selected tenant', async () => {
    const first = await (await request('tenants/' + a, adminToken)).json();
    const second = await (await request('tenants/' + b, adminToken)).json();
    expect(first.usage).toEqual({
      chatbots: '1',
      documents: '2',
      conversations: '1',
      storage_bytes: '17',
      requests: '2',
      tokens: '13'
    });
    expect(second.usage).toEqual({
      chatbots: '0',
      documents: '0',
      conversations: '0',
      storage_bytes: '0',
      requests: '0',
      tokens: '0'
    });
  });
  it('paginates real audit rows with tenant, action and inclusive UTC date filters and safe columns', async () => {
    const filtered = 'audit?tenant=' + a + '&action=' + marker;
    const first = await request(filtered + '&pageSize=1', adminToken);
    const second = await request(filtered + '&pageSize=1&page=2', adminToken);
    expect(first.headers.get('x-has-next')).toBe('true');
    expect(second.headers.get('x-has-next')).toBe('false');
    const [entry] = await first.json(),
      [prior] = await second.json();
    expect(entry.id).not.toBe(prior.id);
    const selected = await (
      await request(filtered + '&from=2024-06-15&to=2024-06-15', adminToken)
    ).json();
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({ tenant_id: a, id: prior.id, action: marker });
    expect(selected[0]).not.toHaveProperty('metadata');
    expect((await request(filtered + '&from=2024-02-31', adminToken)).status).toBe(400);
    expect(await (await request('audit?action=' + marker, adminToken)).json()).toHaveLength(4);
  });
  it('rejects unauthenticated visitors and tenant owners at every management read boundary', async () => {
    for (const path of ['tenants', 'tenants/' + a, 'tenants/' + b, 'audit?tenant=' + a]) {
      expect((await request(path, 'unknown')).status).toBe(401);
      expect((await request(path, memberToken)).status).toBe(403);
    }
    const denied = await db.query('SELECT id FROM admin_audit_events($1,$2,$3,NULL,NULL,0,10)', [
      hashToken(memberToken),
      a,
      marker
    ]);
    expect(denied.rows).toEqual([]);
  });
  it('validates, assigns and settles a manual bill once with Super Admin authority', async () => {
    const write = (path: string, body: unknown, method = 'POST', token = adminToken) =>
      handleApiRequest(
        new Request('http://localhost/v1/admin/' + path, {
          method,
          headers: {
            cookie: 'session=' + token + '; csrf=bill',
            'x-csrf-token': 'bill',
            'x-forwarded-for': marker
          },
          body: JSON.stringify(body)
        }),
        services
      );
    const base = 'tenants/' + a;
    const draft = { name: marker, billingInterval: 'monthly', amountCents: 1000 };
    expect((await write('plans', draft, 'POST', memberToken)).status).toBe(403);
    expect((await write('plans', { ...draft, amountCents: -1 })).status).toBe(400);
    const p = await write('plans', draft);
    expect(p.status).toBe(201);
    const planId = (await p.json()).id;
    expect((await write('plans/' + planId, { isActive: false }, 'PATCH')).status).toBe(200);
    expect((await write(base + '/subscription', { planId })).status).toBe(404);
    expect(
      (await write('plans/' + planId, { isActive: true, billingInterval: 'yearly' }, 'PATCH'))
        .status
    ).toBe(200);
    const assigned = await write(base + '/subscription', { planId });
    expect(assigned.status).toBe(201);
    const subscriptionId = (await assigned.json()).id;
    const invoice = { amountCents: 1000, subscriptionId };
    expect((await write('tenants/' + b + '/invoices', invoice)).status).toBe(404);
    const i = await write(base + '/invoices', invoice);
    expect(i.status).toBe(201);
    const invoiceId = (await i.json()).id;
    const payments = base + '/invoices/' + invoiceId + '/payments';
    expect((await write(payments, { amountCents: 999 })).status).toBe(409);
    expect((await write(payments, { amountCents: 1000, reference: marker })).status).toBe(201);
    expect((await write(payments, { amountCents: 1000 })).status).toBe(409);
    expect((await request(base + '/billing', memberToken)).status).toBe(403);
    const history = await (await request(base + '/billing', adminToken)).json();
    expect(history.subscriptions[0]).toMatchObject({
      id: subscriptionId,
      billing_interval: 'yearly'
    });
    expect(history.invoices[0]).toMatchObject({ id: invoiceId, status: 'paid' });
    expect(history.payments).toHaveLength(1);
    expect(history.payments[0]).toMatchObject({
      invoice_id: invoiceId,
      reference: marker,
      amount_cents: 1000
    });
  });
});
