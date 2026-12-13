import { allocate, billingWrite } from './billing/manual.js';
import { consumeVerifiedEvent } from './billing/payment-provider.js';
import { processBillingSchedule } from './billing/schedule.js';
import { getEntitlement } from './billing/entitlements.js';
import { meteredProviderCall, TokenBudgetExceeded } from './token-budget.js';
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
  const financialTenants: string[] = [],
    financialPlans: string[] = [];
  async function financialFixture() {
    const tenant = randomUUID(),
      name = randomUUID();
    financialTenants.push(tenant);
    financialPlans.push(name);
    await db.query(
      "INSERT INTO tenants(id,name,slug,status) VALUES($1::uuid,$1::uuid::text,$2,'active')",
      [tenant, 'finance-' + tenant]
    );
    const send = (path: string, value: object, key = randomUUID(), token = adminToken) =>
      write('tenants/' + tenant + '/' + path, value, 'POST', token, 'bill', randomUUID(), key);
    const planResponse = await write(
      'plans',
      {
        name,
        currency: 'JPY',
        amountCents: 900,
        billingInterval: 'monthly',
        limits: { chatbots: 2 }
      },
      'POST',
      adminToken,
      'bill',
      randomUUID()
    );
    expect(planResponse.status).toBe(201);
    return {
      tenant,
      send,
      scope: { tenantId: tenant, userId: admin },
      plan: (await planResponse.json()).id as string
    };
  }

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

  const write = (
    path: string,
    body: unknown,
    method = 'POST',
    token = adminToken,
    csrf = 'bill',
    ip: string = marker,
    key?: string,
    limiter = services.limiter
  ) =>
    handleApiRequest(
      new Request('http://localhost/v1/admin/' + path, {
        method,
        headers: {
          cookie: 'session=' + token + '; csrf=bill',
          'x-csrf-token': csrf,
          'x-forwarded-for': ip,
          ...(key ? { 'idempotency-key': key } : {})
        },
        body: JSON.stringify(body)
      }),
      { ...services, limiter }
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
    const cleanup = createDatabase(process.env.MIGRATION_DATABASE_URL!);
    try {
      for (const tenantId of [a, b, ...financialTenants])
        await cleanup.withTenantScope({ tenantId, userId: admin }, async (c) => {
          await c.query(
            'UPDATE subscriptions SET renewal_invoice_id=NULL WHERE tenant_id=app_tenant_id()'
          );
          for (const table of [
            'billing_payment_issues',
            'billing_notices',
            'billing_events',
            'billing_commands',
            'billing_credits',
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
      await db.query('DELETE FROM tenants WHERE id=ANY($1::uuid[])', [[a, b, ...financialTenants]]);
      await cleanup.query('DELETE FROM plans WHERE name=ANY($1::text[])', [
        [marker, marker + '-audit', marker + '-terms', ...financialPlans]
      ]);
      await db.query('DELETE FROM users WHERE id IN ($1,$2)', [admin, member]);
    } finally {
      await cleanup.close();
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
  it('audits plan writes with the verified actor and protects global audit records', async () => {
    const created = await write('plans', {
      name: marker + '-audit',
      amountCents: 0,
      billingInterval: 'monthly'
    });
    expect(created.status).toBe(201);
    const plan = await created.json();
    expect((await write('plans/' + plan.id, { isActive: false }, 'PATCH')).status).toBe(200);
    expect(
      (await write('plans/' + plan.id, { isActive: true, billingInterval: 'yearly' }, 'PATCH'))
        .status
    ).toBe(200);
    for (const action of ['plan.created', 'plan.updated', 'plan.activated', 'plan.deactivated']) {
      const matches = (await (await request('audit?action=' + action, adminToken)).json()).filter(
        (r: { target_id: string }) => r.target_id === plan.id
      );
      expect(matches).toHaveLength(1);
      expect(matches[0]).toMatchObject({
        actor_user_id: admin,
        tenant_id: null,
        target_type: 'plan'
      });
      expect(matches[0]).not.toHaveProperty('metadata');
      expect((await request('audit?action=' + action, memberToken)).status).toBe(403);
    }
    const owner = createDatabase(process.env.MIGRATION_DATABASE_URL!);
    try {
      const row = (
        await owner.query(
          "SELECT metadata FROM audit_logs WHERE target_id=$1 AND action='plan.updated'",
          [plan.id]
        )
      ).rows[0]!;
      await expect(
        db.withTransaction(async (c) => {
          await c.query("SELECT set_config('app.plan_session_digest',$1,true)", [
            hashToken(adminToken)
          ]);
          await c.query('UPDATE plans SET amount_cents=99 WHERE id=$1', [plan.id]);
          throw new Error('rollback fixture');
        })
      ).rejects.toThrow('rollback fixture');
      expect(
        (await db.query('SELECT amount_cents FROM plans WHERE id=$1', [plan.id])).rows[0]
          ?.amount_cents
      ).toBe(0);
      expect(
        (
          await owner.query(
            "SELECT count(*)::int AS n FROM audit_logs WHERE target_id=$1 AND action='plan.updated'",
            [plan.id]
          )
        ).rows[0]?.n
      ).toBe(1);
      expect(row.metadata.before.billing_interval).toBe('monthly');
      expect(row.metadata.after.billing_interval).toBe('yearly');
    } finally {
      await owner.close();
    }
  });
  it('preserves effective access across concurrent scheduled and immediate replacements', async () => {
    const created = await write('plans', {
      name: marker + '-terms',
      amountCents: 100,
      billingInterval: 'monthly'
    });
    expect(created.status).toBe(201);
    const planId = (await created.json()).id;
    const path = 'tenants/' + b + '/subscription';
    const assign = (body: object) =>
      write(path, { planId, ...body }, 'POST', adminToken, 'bill', b);
    // Legacy assignment could cancel a future term before it ever took effect.
    await db.withTenantScope({ tenantId: b, userId: admin }, (c) =>
      c.query(
        `INSERT INTO subscriptions(tenant_id,plan_id,status,starts_at,ends_at)
       VALUES(app_tenant_id(),$1,'cancelled',now()+interval '1 week',now()+interval '2 weeks')`,
        [planId]
      )
    );
    const first = await assign({});
    expect(first.status).toBe(201);
    const initial = await first.json();
    const immediate = await assign({});
    expect(immediate.status).toBe(201);
    const current = await immediate.json();
    const start = new Date(Date.now() + 86400000);
    const end = new Date(start.getTime() + 86400000);
    const schedule = { startsAt: start.toISOString(), endsAt: end.toISOString() };
    const results = await Promise.all([assign(schedule), assign(schedule)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const future = await results.find((r) => r.status === 201)!.json();
    expect(future.status).toBe('scheduled');
    const scope = { tenantId: b, userId: admin };
    const check = (at: Date) => db.withTenantScope(scope, (c) => getEntitlement(c, at));
    expect(await check(new Date(new Date(initial.starts_at).getTime() - 1))).toMatchObject({
      allowed: false,
      subscription: { id: initial.id, status: 'scheduled' }
    });
    expect((await check(new Date(initial.starts_at))).subscription?.id).toBe(initial.id);
    expect((await check(new Date(current.starts_at))).subscription?.id).toBe(current.id);
    expect((await check(new Date(start.getTime() - 1))).subscription?.id).toBe(current.id);
    expect(await check(start)).toMatchObject({ allowed: true, subscription: { id: future.id } });
    expect(await check(end)).toMatchObject({
      allowed: false,
      subscription: { id: future.id, status: 'expired' }
    });
    const billing = (token: string) =>
      handleApiRequest(
        new Request('http://localhost/v1/tenants/' + b + '/billing', {
          headers: { cookie: 'session=' + token }
        }),
        services
      );
    expect((await (await billing(adminToken)).json()).subscription).toMatchObject({
      id: current.id,
      status: 'active'
    });
    expect((await billing(memberToken)).status).toBe(403);
    const meter = () =>
      meteredProviderCall(
        db,
        scope,
        { kind: 'embedding', provider: 'fixture', model: 'fixture' },
        1,
        async () => ({ inputTokens: 1 })
      );
    expect(await meter()).toEqual({ inputTokens: 1 });
    for (const status of ['trial', 'grace_period', 'past_due', 'suspended', 'cancelled']) {
      await db.withTenantScope(scope, (c) =>
        c.query('UPDATE subscriptions SET status=$2 WHERE tenant_id=app_tenant_id() AND id=$1', [
          current.id,
          status
        ])
      );
      expect(await check(new Date())).toMatchObject({ allowed: false, subscription: { status } });
      expect((await (await billing(adminToken)).json()).subscription.status).toBe(status);
      await expect(meter()).rejects.toBeInstanceOf(TokenBudgetExceeded);
    }
  });
  it('settles zero invoices once without a payment and rejects invalid amounts', async () => {
    const path = 'tenants/' + b + '/invoices';
    for (const amountCents of [-1, 0.5, 2147483648])
      expect((await write(path, { amountCents })).status).toBe(400);
    const zero = await write(path, { amountCents: 0 });
    expect(zero.status).toBe(201);
    const invoice = await zero.json();
    expect(invoice.status).toBe('settled_zero');
    for (let i = 0; i < 2; i++)
      expect((await write(path + '/' + invoice.id + '/payments', { amountCents: 1 })).status).toBe(
        409
      );
    const history = await (await request('tenants/' + b + '/billing', adminToken)).json();
    expect(history.payments).toEqual([]);
    expect(history.invoices[0]).toMatchObject({
      id: invoice.id,
      paid_at: null,
      status: 'settled_zero'
    });
    const events = await (
      await request('audit?tenant=' + b + '&action=invoice.zero_balance_settled', adminToken)
    ).json();
    expect(events.filter((r: { target_id: string }) => r.target_id === invoice.id)).toHaveLength(1);
  });
  it('separates exhausted billing write limits from invalid CSRF on every write path', async () => {
    // PostgreSQL now() is transaction-stable. Keep all limiter calls in one real
    // window even when the wall clock crosses a minute during the requests.
    await db.withTransaction(async (client) => {
      const limiter = new PostgresRateLimiter({ ...db, query: client.query.bind(client) });
      const ip = randomUUID();
      for (const group of ['admin-plan', 'admin-billing'])
        for (let i = 0; i < 20; i++) expect(await limiter.allow(group + ':' + ip, 20)).toBe(true);
      for (const [path, method] of [
        ['plans', 'POST'],
        ['plans/' + a, 'PATCH'],
        ['tenants/' + b + '/subscription', 'POST'],
        ['tenants/' + b + '/invoices', 'POST'],
        ['tenants/' + b + '/invoices/' + a + '/payments', 'POST']
      ] as const) {
        const hostile = await write(path, {}, method, adminToken, 'wrong', ip, undefined, limiter);
        expect(hostile.status).toBe(403);
        expect(await hostile.json()).toEqual({ error: 'CSRF_INVALID' });
        const limited = await write(path, {}, method, adminToken, 'bill', ip, undefined, limiter);
        expect(limited.status).toBe(429);
        expect(await limited.json()).toEqual({ error: 'RATE_LIMITED' });
      }
    });
  });
  it('pins assigned terms and snapshots invoice lines, allocates partial payments and credits exactly once', async () => {
    const { tenant, scope, plan, send } = await financialFixture();
    const sub = await send('subscription', { planId: plan });
    expect(sub.status).toBe(201);
    const subscriptionId = (await sub.json()).id;
    expect(
      (
        await write(
          'plans/' + plan,
          { amountCents: 1600, currency: 'EUR', limits: { chatbots: 0 } },
          'PATCH',
          adminToken,
          'bill',
          randomUUID()
        )
      ).status
    ).toBe(200);
    expect(await db.withTenantScope(scope, (c) => getEntitlement(c))).toMatchObject({
      allowed: true,
      subscription: { currency: 'JPY', amount_cents: 900, revision: 1, limits: { chatbots: 2 } }
    });
    const items = [{ description: 'Service units', quantity: 3, unitAmount: 300 }];
    expect(
      (await send('invoices', { subscriptionId, items, amountCents: 901, currency: 'JPY' })).status
    ).toBe(400);
    expect(
      (await send('invoices', { subscriptionId, items, amountCents: 900, currency: 'EUR' })).status
    ).toBe(409);
    const cmd = randomUUID(),
      draft = { subscriptionId, items, amountCents: 900, currency: 'JPY' };
    const invoice = await send('invoices', draft, cmd);
    expect(invoice.status).toBe(201);
    const id = (await invoice.json()).id,
      path = 'invoices/' + id;
    expect((await (await send('invoices', draft, cmd)).json()).id).toBe(id);
    expect(
      (
        await send(
          path + '/payments',
          { amountCents: 300, reference: 'wire-a' },
          randomUUID(),
          memberToken
        )
      ).status
    ).toBe(403);
    const issueKey = randomUUID();
    const issue = await send(path + '/issues', { reason: 'bank_rejected' }, issueKey);
    expect(issue.status).toBe(201);
    expect(
      (await (await send(path + '/issues', { reason: 'bank_rejected' }, issueKey)).json()).id
    ).toBe((await issue.json()).id);
    expect(
      (
        await db.withTenantScope(scope, (c) =>
          c.query('SELECT outstanding_cents FROM billing_balances WHERE id=$1', [id])
        )
      ).rows[0]?.outstanding_cents
    ).toBe(900);
    const key = randomUUID(),
      partial = { amountCents: 300, reference: 'wire-a' };
    const replies = await Promise.all([
      send(path + '/payments', partial, key),
      send(path + '/payments', partial, key)
    ]);
    expect(replies.map((v) => v.status)).toEqual([201, 201]);
    const receipt = (await replies[0]!.json()).id;
    expect((await replies[1]!.json()).id).toBe(receipt);
    expect((await send(path + '/payments', partial)).status).toBe(409);
    expect((await send(path + '/payments', { ...partial, amountCents: 200 }, key)).status).toBe(
      409
    );
    expect(
      (await send(path + '/credits', { amountCents: 601, reference: 'Invalid over-credit' })).status
    ).toBe(409);
    expect(
      (await send(path + '/credits', { amountCents: 100, reference: 'Service adjustment' })).status
    ).toBe(201);
    expect((await send(path + '/payments', { amountCents: 500, reference: 'wire-b' })).status).toBe(
      201
    );
    const get = (token: string, suffix: string, t = tenant) =>
      handleApiRequest(
        new Request('http://localhost/v1/tenants/' + t + '/billing/' + suffix, {
          headers: { cookie: 'session=' + token }
        }),
        services
      );
    const detail = await get(adminToken, 'invoices/' + id);
    expect(detail.headers.get('content-disposition')).toContain('attachment');
    expect(await detail.json()).toMatchObject({
      currency: 'JPY',
      line_items: items,
      status: 'settled_with_credit',
      outstanding_minor: 0,
      paid_minor: 800,
      credited_minor: 100
    });
    expect(await (await get(adminToken, 'receipts/' + receipt)).json()).toMatchObject({
      currency: 'JPY',
      received_minor: 300,
      invoice_id: id
    });
    expect((await get(memberToken, 'invoices/' + id)).status).toBe(403);
    expect((await get(memberToken, 'receipts/' + receipt, a)).status).toBe(404);
    expect(
      (
        await db.withTenantScope({ tenantId: a, userId: member }, (c) =>
          c.query('SELECT * FROM billing_balances WHERE id=$1', [id])
        )
      ).rows
    ).toHaveLength(0);
    await expect(
      db.withTenantScope(scope, (c) =>
        c.query('UPDATE invoices SET amount_cents=1 WHERE id=$1', [id])
      )
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      db.query('UPDATE plan_terms SET amount_cents=1 WHERE plan_id=$1', [plan])
    ).rejects.toMatchObject({ code: '42501' });
    const audit = await (
      await request('audit?tenant=' + tenant + '&action=payment.recorded', adminToken)
    ).json();
    expect(audit).toHaveLength(2);
  });
  it('renews pinned periods once, grants explicitly configured grace and reinstates only after settlement', async () => {
    const { scope, send, plan } = await financialFixture();
    const end = new Date(Date.now() - 86400000),
      start = new Date(end.getTime() - 20 * 86400000);
    const sub = (
      await (
        await send('subscription', {
          planId: plan,
          startsAt: start.toISOString(),
          endsAt: end.toISOString()
        })
      ).json()
    ).id;
    const path = 'subscriptions/' + sub + '/lifecycle';
    expect((await send(path, { action: 'enable-renewal-invoicing', graceDays: 3 })).status).toBe(
      200
    );
    await Promise.all([processBillingSchedule(db, 7), processBillingSchedule(db, 7)]);
    const records = await db.withTenantScope(scope, (c) =>
      c.query('SELECT id,renewal_invoice_id,starts_at FROM subscriptions WHERE renewed_from=$1', [
        sub
      ])
    );
    expect(records.rows).toHaveLength(1);
    const child = records.rows[0]!,
      childPath = 'subscriptions/' + child.id + '/lifecycle';
    expect((await send(path, { action: 'renew', graceDays: 3 })).status).toBe(409);
    const decide = (at?: Date) => db.withTenantScope(scope, (c) => getEntitlement(c, at));
    expect(await decide()).toMatchObject({
      allowed: true,
      subscription: { status: 'renewal_grace', id: child.id }
    });
    expect(await decide(new Date(end.getTime() + 3 * 86400000))).toMatchObject({
      allowed: false,
      subscription: { status: 'past_due' }
    });
    expect(
      (
        await db.withTenantScope(scope, (c) =>
          c.query(
            "SELECT target_id FROM billing_notices WHERE kind='invoice_overdue' AND tenant_id=app_tenant_id()"
          )
        )
      ).rows
    ).toEqual([{ target_id: child.renewal_invoice_id }]);
    expect((await send(childPath, { action: 'suspend' })).status).toBe(200);
    expect(
      (
        await send('invoices/' + child.renewal_invoice_id + '/payments', {
          amountCents: 900,
          reference: 'wire-renewal'
        })
      ).status
    ).toBe(201);
    expect((await decide()).allowed).toBe(false);
    expect((await send(childPath, { action: 'resume' })).status).toBe(200);
    expect(await decide()).toMatchObject({ allowed: true, subscription: { status: 'active' } });
    expect((await send(childPath, { action: 'cancel-at-end' })).status).toBe(200);
    const active = await decide();
    expect(await decide(new Date(active.subscription!.ends_at))).toMatchObject({
      allowed: false,
      subscription: { status: 'cancelled' }
    });
    expect((await send(childPath, { action: 'renew', graceDays: 0 })).status).toBe(409);
    expect((await send(childPath, { action: 'cancel-now' })).status).toBe(200);
    expect((await decide()).allowed).toBe(false);
  }, 20_000);
  it('rolls back allocations, invoice settlement, audit and retry key together', async () => {
    const { scope, send } = await financialFixture();
    const created = await send('invoices', {
      amountCents: 25,
      currency: 'EUR',
      items: [{ description: 'Review', quantity: 1, unitAmount: 25 }]
    });
    expect(created.status).toBe(201);
    const id = (await created.json()).id,
      key = randomUUID();
    const req = new Request(
      'http://localhost/v1/admin/tenants/' + scope.tenantId + '/invoices/' + id + '/payments',
      { method: 'POST', headers: { 'idempotency-key': key } }
    );
    await expect(
      billingWrite(db, scope, req, { amountCents: 25 }, async (c) => {
        expect((await allocate(c, admin, id, 25, 'receipt-rollback', false, key)).status).toBe(201);
        throw new Error('rollback allocation');
      })
    ).rejects.toThrow('rollback allocation');
    await db.withTenantScope(scope, async (c) => {
      expect(
        (await c.query('SELECT status,outstanding_cents FROM billing_balances WHERE id=$1', [id]))
          .rows[0]
      ).toEqual({ status: 'open', outstanding_cents: 25 });
      for (const q of [
        "SELECT id FROM audit_logs WHERE action='payment.recorded'",
        'SELECT id FROM payment_records',
        'SELECT command_id FROM billing_commands WHERE command_id=$1'
      ])
        expect((await c.query(q, q.includes('$1') ? [key] : [])).rows).toHaveLength(0);
    });
    const post = () =>
      send('invoices/' + id + '/payments', { amountCents: 25, reference: randomUUID() });
    expect((await Promise.all([post(), post()])).map((r) => r.status).sort()).toEqual([201, 409]);
  });
  it('switches revisions at a scheduled downgrade and reinstates an unpaid renewal on full settlement', async () => {
    const { plan, scope, send } = await financialFixture();
    const end = new Date(Date.now() - 3 * 86400000),
      start = new Date(end.getTime() - 28 * 86400000);
    const first = await send('subscription', {
      planId: plan,
      startsAt: start.toISOString(),
      endsAt: end.toISOString()
    });
    expect(first.status).toBe(201);
    const renew = await send('subscriptions/' + (await first.json()).id + '/lifecycle', {
      action: 'renew',
      graceDays: 0
    });
    expect(renew.status).toBe(201);
    const { invoiceId } = await renew.json();
    const decide = (at?: Date) => db.withTenantScope(scope, (c) => getEntitlement(c, at));
    expect(await decide()).toMatchObject({ allowed: false, subscription: { status: 'past_due' } });
    expect(
      (
        await send('invoices/' + invoiceId + '/payments', {
          amountCents: 450,
          reference: 'first-half'
        })
      ).status
    ).toBe(201);
    expect((await decide()).allowed).toBe(false);
    expect(
      (
        await send('invoices/' + invoiceId + '/payments', {
          amountCents: 450,
          reference: 'second-half'
        })
      ).status
    ).toBe(201);
    expect((await decide()).allowed).toBe(true);
    expect(
      (
        await write(
          'plans/' + plan,
          { amountCents: 100, limits: { chatbots: 1 } },
          'PATCH',
          adminToken,
          'bill',
          randomUUID()
        )
      ).status
    ).toBe(200);
    const boundary = new Date(Date.now() + 86400000);
    expect(
      (await send('subscription', { planId: plan, startsAt: boundary.toISOString() })).status
    ).toBe(201);
    expect(await decide(new Date(boundary.getTime() - 1))).toMatchObject({
      subscription: { revision: 1, amount_cents: 900, limits: { chatbots: 2 } }
    });
    expect(await decide(boundary)).toMatchObject({
      subscription: { revision: 2, amount_cents: 100, limits: { chatbots: 1 } }
    });
  });
  it('requires provider verification before applying an event and rolls the replay guard back with a failed mutation', async () => {
    const { scope } = await financialFixture();
    const bytes = new TextEncoder().encode('fixture');
    let applications = 0;
    const consume = (valid: boolean, fail = false, data = bytes) =>
      db.withTenantScope(scope, (c) =>
        consumeVerifiedEvent(
          c,
          'contract-fixture',
          {
            verifyWebhook: async () => {
              if (!valid) throw new Error('Invalid signature');
              return { eventId: 'event-1', externalId: 'object-1', state: 'confirmed' };
            }
          },
          data,
          new Headers(),
          async () => {
            if (fail) throw new Error('Rollback fixture');
            applications++;
          }
        )
      );
    await expect(consume(false)).rejects.toThrow('Invalid signature');
    await expect(consume(true, true)).rejects.toThrow('Rollback fixture');
    expect(await consume(true)).toBe('applied');
    expect(await consume(true)).toBe('duplicate');
    await expect(consume(true, false, new Uint8Array([1]))).rejects.toThrow('content conflict');
    expect(applications).toBe(1);
  });
  it('restores the recorded service state and fails closed for an undocumented legacy suspension', async () => {
    const { scope, send, plan } = await financialFixture();
    const term = await send('subscription', { planId: plan });
    const id = (await term.json()).id;
    const lifecycle = 'subscriptions/' + id + '/lifecycle';
    const set = (status: string) =>
      db.withTenantScope(scope, (c) =>
        c.query('UPDATE subscriptions SET status=$2 WHERE tenant_id=app_tenant_id() AND id=$1', [
          id,
          status
        ])
      );
    await set('trial');
    expect((await send(lifecycle, { action: 'suspend' })).status).toBe(200);
    expect((await send(lifecycle, { action: 'suspend' })).status).toBe(200);
    expect(await (await send(lifecycle, { action: 'resume' })).json()).toMatchObject({
      status: 'trial'
    });
    await set('suspended');
    expect((await send(lifecycle, { action: 'resume' })).status).toBe(409);
    expect((await db.withTenantScope(scope, (c) => getEntitlement(c))).allowed).toBe(false);
  });
});
