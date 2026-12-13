import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@rag/database';
import { hashPassword } from '@rag/security';
import { AuthenticationService } from '../auth.js';
import { PostgresRateLimiter } from '../security.js';
import { DevelopmentMailAdapter, MembershipService } from '../memberships.js';
import { handleApiRequest } from '../routes.js';
import { gatewayId, type HostedGateway } from './checkout.js';
import { processBillingSchedule } from './schedule.js';
import { getEntitlement } from './entitlements.js';

describe('Hosted checkout contract', () => {
  if (!process.env.DATABASE_URL) throw new Error('Disposable PostgreSQL required');
  const db = createDatabase(process.env.DATABASE_URL);
  afterAll(() => db.close());
  async function fixture() {
    const tenantId = randomUUID(),
      userId = randomUUID(),
      planId = randomUUID(),
      password = randomBytes(18).toString('hex'),
      email = userId + '@example.invalid';
    const scope = { tenantId, userId };
    await db.query("INSERT INTO tenants(id,name,slug) VALUES($1,'Checkout',$1::uuid::text)", [
      tenantId
    ]);
    await db.query("INSERT INTO users(id,email,password_hash,status) VALUES($1,$2,$3,'active')", [
      userId,
      email,
      await hashPassword(password)
    ]);
    await db.query(
      "INSERT INTO plans(id,name,billing_interval,amount_cents,currency) VALUES($1,$1::uuid::text,'monthly',900,'USD')",
      [planId]
    );
    await db.withTenantScope(scope, (c) =>
      c.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role,status) VALUES(app_tenant_id(),app_user_id(),'client_owner','active')"
      )
    );
    const auth = new AuthenticationService(db);
    const session = (await auth.login(email, password))!;
    const secret = randomBytes(32);
    const sign = (data: Uint8Array | string) =>
      createHmac('sha256', secret).update(data).digest('hex');
    let order: Parameters<HostedGateway['create']>[0];
    const externalId = randomUUID();
    const receipt = () => ({
      ...order,
      state: 'confirmed' as const,
      externalId,
      eventId: randomUUID()
    });
    const checkout: HostedGateway = {
      account: planId,
      environment: 'sandbox',
      origin: 'https://gateway.invalid',
      async create(input) {
        order = input;
        return { externalId, url: 'https://gateway.invalid/pay' };
      },
      async reconcile() {
        return receipt();
      },
      async verifyWebhook(raw, h) {
        if (sign(raw) !== h.get('signature')) throw new Error('Invalid signature');
        return JSON.parse(new TextDecoder().decode(raw));
      }
    };
    const services = {
      database: db,
      checkout,
      auth,
      limiter: new PostgresRateLimiter(db),
      memberships: new MembershipService(db),
      mail: new DevelopmentMailAdapter()
    };
    const invoke = (path: string, headers: Record<string, string>, body: string) =>
      handleApiRequest(
        new Request('https://api.invalid/v1/' + path, { method: 'POST', headers, body }),
        services
      );
    const command = { planId, revision: 1, commandId: randomUUID() };
    const start = (args: object = {}, tenant = tenantId, csrf = 'valid') =>
      invoke(
        'tenants/' + tenant + '/billing/checkout',
        { cookie: 'session=' + session.token + '; csrf=valid', 'x-csrf-token': csrf },
        JSON.stringify({ ...command, ...args })
      );
    const deliver = (event: object, valid = true) => {
      const data = JSON.stringify(event);
      return invoke('billing/settlement', { signature: valid ? sign(data) : 'invalid' }, data);
    };
    const summary = () =>
      db.withTenantScope(scope, async (c) => ({
        term: (await getEntitlement(c)).subscription,
        rows: (await c.query('SELECT state,invoice_id FROM billing_checkouts')).rows,
        payments: (await c.query('SELECT amount_cents,invoice_id FROM payment_records')).rows,
        invoices: (await c.query('SELECT amount_cents,status,currency FROM invoices')).rows
      }));
    return { checkout, scope, receipt, start, deliver, summary, planId };
  }
  it('rejects wrong tenant, CSRF, environment, changed prices and user-supplied financial terms', async () => {
    const f = await fixture();
    expect(gatewayId(f.checkout, true)).toBeNull();
    expect((await f.start({}, randomUUID())).status).toBe(403);
    expect((await f.start({}, f.scope.tenantId, 'bad')).status).toBe(403);
    expect((await f.start({ amount: 1 })).status).toBe(400);
    await db.query('UPDATE plans SET amount_cents=901 WHERE id=$1', [f.planId]);
    expect((await f.start()).status).toBe(409);
    expect((await f.summary()).rows).toEqual([]);
  });
  it('binds signed settlement to tenant, order, amount, merchant and immutable revision exactly once', async () => {
    const f = await fixture();
    const opens = await Promise.all([f.start(), f.start()]);
    expect(opens.some((x) => x.status === 200)).toBe(true);
    expect((await f.summary()).rows).toHaveLength(1);
    expect((await f.summary()).term).toBeNull();
    const event = f.receipt();
    expect((await f.deliver(event, false)).status).toBe(400);
    expect((await f.deliver({ ...event, gateway: 'live:wrong' })).status).toBe(400);
    for (const override of [
      { money: { currency: 'USD', minorUnits: 899 } },
      { money: { currency: 'EUR', minorUnits: 900 } },
      { tenantId: randomUUID() },
      { externalId: randomUUID() },
      { checkoutId: randomUUID() }
    ]) {
      expect((await f.deliver({ ...event, ...override })).status).toBe(503);
    }
    expect((await f.summary()).payments).toHaveLength(0);
    await db.query('UPDATE plans SET amount_cents=901 WHERE id=$1', [f.planId]);
    const responses = await Promise.all([f.deliver(event), f.deliver(event)]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect((await Promise.all(responses.map(async (r) => (await r.json()).result))).sort()).toEqual(
      ['applied', 'duplicate']
    );
    expect((await f.deliver({ ...event, state: 'declined' })).status).toBe(503);
    expect((await f.deliver({ ...event, eventId: randomUUID(), state: 'declined' })).status).toBe(
      200
    );
    const result = await f.summary();
    expect(result.term).toMatchObject({ status: 'active', revision: 1, amount_cents: 900 });
    expect(result.invoices).toEqual([{ amount_cents: 900, status: 'paid', currency: 'USD' }]);
    expect(result.payments).toEqual([
      { amount_cents: 900, invoice_id: result.rows[0]!.invoice_id }
    ]);
    expect((await f.start({ commandId: randomUUID(), revision: 2 })).status).toBe(409);
  });
  it('preserves a concurrent suspension and records confirmed money for review without granting access', async () => {
    const f = await fixture();
    expect((await f.start()).status).toBe(200);
    await db.query("UPDATE tenants SET status='suspended' WHERE id=$1", [f.scope.tenantId]);
    expect((await f.deliver(f.receipt())).status).toBe(200);
    const result = await f.summary();
    expect(result.rows[0]?.state).toBe('review');
    expect(result.term).toBeNull();
    expect(result.payments).toHaveLength(0);
  });
  it('recovers a lost creation response and missing callback through leased scheduled reconciliation', async () => {
    const f = await fixture();
    const create = f.checkout.create;
    let id = '';
    f.checkout.create = async (input) => {
      id = input.checkoutId;
      throw Error('lost');
    };
    expect((await f.start()).status).toBe(503);
    f.checkout.create = create;
    const tick = async () => {
      await db.withTenantScope(f.scope, (c) =>
        c.query("UPDATE billing_checkouts SET next_at=now()-interval '1 second' WHERE id=$1", [id])
      );
      await processBillingSchedule(db, 7, f.checkout);
    };
    await tick();
    expect(f.receipt().checkoutId).toBe(id);
    expect((await f.summary()).rows[0]?.state).toBe('pending');
    await tick();
    expect((await f.summary()).payments).toHaveLength(1);
  });
  it('never redirects to another host or grants service for a disputed late success', async () => {
    const f = await fixture();
    const original = f.checkout.create;
    f.checkout.create = async (i, s) => ({
      ...(await original(i, s)),
      url: 'https://gateway.invalid.other.invalid/pay'
    });
    expect((await f.start()).status).toBe(503);
    expect((await f.summary()).term).toBeNull();
    f.checkout.create = original;
    await db.withTenantScope(f.scope, (c) =>
      c.query('UPDATE billing_checkouts SET next_at=now() WHERE tenant_id=app_tenant_id()')
    );
    expect((await f.start()).status).toBe(200);
    expect((await f.deliver({ ...f.receipt(), state: 'declined' })).status).toBe(200);
    expect((await f.deliver(f.receipt())).status).toBe(200);
    const result = await f.summary();
    expect(result.rows[0]?.state).toBe('review');
    expect(result.term).toBeNull();
    expect(result.payments).toHaveLength(0);
  });
});
