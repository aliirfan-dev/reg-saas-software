import { createHash, randomUUID } from 'node:crypto';
import type { Database, ScopedClient, TenantScope } from '@rag/database';
import { z } from 'zod';
import { nextPeriod } from '../billing-input.js';
import { allocate } from './manual.js';
import { recordVerifiedEvent, type Money, type PaymentProvider } from './payment-provider.js';

const identifier = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9_.:-]+$/);
const binding = z.object({
  tenantId: z.uuid(),
  checkoutId: z.uuid(),
  gateway: identifier,
  externalId: identifier
});
const receipt = binding.extend({
  state: z.enum(['confirmed', 'declined', 'pending']),
  money: z.object({
    minorUnits: z.number().int().positive(),
    currency: z.string().regex(/^[A-Z]{3}$/)
  })
});
type Bound = z.infer<typeof binding>;
// The adapter binds signed metadata to its configured merchant account and environment.
// create must return the same external ID across ambiguous retries of a checkout ID.
export interface HostedGateway {
  account: string;
  environment: 'sandbox' | 'live';
  origin: string;
  create(
    input: Omit<Bound, 'externalId'> & { money: Money; interval: string },
    signal: AbortSignal
  ): Promise<{ externalId: string; url: string }>;
  verifyWebhook(
    raw: Uint8Array,
    headers: Headers
  ): Promise<Awaited<ReturnType<PaymentProvider['verifyWebhook']>> & Bound & { money: Money }>;
  reconcile(externalId: string, signal: AbortSignal): Promise<z.infer<typeof receipt>>;
}
export function gatewayId(g: HostedGateway | undefined, production: boolean) {
  if (
    !g ||
    g.environment !== (production ? 'live' : 'sandbox') ||
    !/^[a-zA-Z0-9_-]{1,70}$/.test(g.account)
  )
    return null;
  try {
    const u = new URL(g.origin);
    if (u.origin !== g.origin || u.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return g.environment + ':' + g.account;
}
const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const reject = (error: string, status = 409) => reply({ error }, status);
const tenantLock = async (c: ScopedClient) =>
  (await c.query('SELECT status FROM tenants WHERE id=app_tenant_id() FOR UPDATE')).rows[0]?.status;
const owner = async (c: ScopedClient, id: string) =>
  (
    await c.query(
      "SELECT 1 FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=app_tenant_id() AND m.user_id=$1 AND m.status='active' AND m.role='client_owner' AND u.status='active' FOR SHARE OF m,u",
      [id]
    )
  ).rows.length > 0;
const conflict = async (c: ScopedClient) =>
  (
    await c.query(
      "SELECT 1 FROM subscriptions WHERE tenant_id=app_tenant_id() AND (status IN ('suspended','deleting') OR (status<>'cancelled' AND (ends_at IS NULL OR ends_at>clock_timestamp()))) LIMIT 1"
    )
  ).rows.length > 0;
const audit = async (c: ScopedClient, id: string, action: string, actor: string | null = null) =>
  c.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),$1,$2,'checkout',$3)",
    [actor, action, id]
  );
const terms = `SELECT b.*,t.amount_cents,t.currency,t.name,t.billing_interval FROM billing_checkouts b JOIN plan_terms t ON (t.plan_id,t.revision)=(b.plan_id,b.revision) WHERE b.tenant_id=app_tenant_id()`;
export async function openCheckout(
  db: Database,
  scope: TenantScope,
  g: HostedGateway,
  gateway: string,
  body: unknown
) {
  const parsed = z
    .strictObject({
      planId: z.uuid(),
      revision: z.number().int().positive().max(2147483647),
      commandId: z.uuid()
    })
    .safeParse(body);
  if (!parsed.success) return reject('INVALID_CHECKOUT', 400);
  const { commandId, planId, revision } = parsed.data;
  const result = await db.withTenantScope(scope, async (c) => {
    const status = await tenantLock(c);
    if (!['active', 'trial'].includes(status) || !(await owner(c, scope.userId)))
      return reject('FORBIDDEN', 403);
    const prior = (
      await c.query(
        "SELECT * FROM billing_checkouts WHERE tenant_id=app_tenant_id() AND (command_id=$1 OR state IN ('creating','pending','review')) ORDER BY (state='review') DESC,(command_id=$1) DESC LIMIT 1",
        [commandId]
      )
    ).rows[0];
    if (prior) {
      if (
        prior.gateway !== gateway ||
        prior.owner_id !== scope.userId ||
        prior.plan_id !== planId ||
        prior.revision !== revision
      )
        return reject('CHECKOUT_CONFLICT');
      if (prior.command_id === commandId || prior.state === 'creating' || prior.state === 'pending')
        return String(prior.id);
      return reject('REVIEW_REQUIRED');
    }
    if (await conflict(c)) return reject('EXISTING_SUBSCRIPTION');
    const plan = (
      await c.query(
        'SELECT id FROM plans WHERE id=$1 AND is_active AND currency IS NOT NULL AND amount_cents>0 FOR SHARE',
        [planId]
      )
    ).rows[0];
    if (
      !plan ||
      (await c.query('SELECT max(revision) AS current FROM plan_terms WHERE plan_id=$1', [planId]))
        .rows[0]?.current !== revision
    )
      return reject('OFFER_CHANGED');
    const id = randomUUID();
    await c.query(
      'INSERT INTO billing_checkouts(id,tenant_id,owner_id,plan_id,revision,command_id,gateway) VALUES($1,app_tenant_id(),app_user_id(),$2,$3,$4,$5)',
      [id, planId, revision, commandId, gateway]
    );
    await audit(c, id, 'checkout.requested', scope.userId);
    return id;
  });
  if (typeof result !== 'string') return result;
  return processCheckout(db, scope.tenantId, result, g, gateway, scope.userId);
}

async function transaction<T>(db: Database, tenant: string, fn: (c: ScopedClient) => Promise<T>) {
  return db.withTransaction(async (c) => {
    await c.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    return fn(c);
  });
}
async function settle(c: ScopedClient, event: z.infer<typeof receipt>) {
  const status = await tenantLock(c);
  const row = (
    await c.query(terms + ' AND b.id=$1 AND b.external_id=$2 AND b.gateway=$3 FOR UPDATE OF b', [
      event.checkoutId,
      event.externalId,
      event.gateway
    ])
  ).rows[0];
  if (!row || row.currency !== event.money.currency || row.amount_cents !== event.money.minorUnits)
    throw new Error('Payment binding mismatch');
  if (row.state === 'settled' || row.state === 'review' || event.state === 'pending') return;
  if (event.state === 'declined' && row.state === 'declined') return;
  const review =
    event.state === 'confirmed' &&
    (row.state !== 'pending' ||
      !['active', 'trial'].includes(status) ||
      !(await owner(c, row.owner_id)) ||
      (await conflict(c)));
  const state = review ? 'review' : event.state === 'confirmed' ? 'settled' : 'declined';
  let invoiceId: string | null = null;
  if (state === 'settled') {
    const start: Date = (await c.query('SELECT clock_timestamp() AS at')).rows[0]!.at;
    const end = nextPeriod(start, row.billing_interval);
    const sub = (
      await c.query(
        "INSERT INTO subscriptions(tenant_id,plan_id,revision,status,billing_interval,starts_at,ends_at) VALUES(app_tenant_id(),$1,$2,'active',$3,$4,$5) RETURNING id",
        [row.plan_id, row.revision, row.billing_interval, start, end]
      )
    ).rows[0]!;
    invoiceId = randomUUID();
    await c.query(
      "INSERT INTO invoices(id,tenant_id,subscription_id,currency,amount_cents,status,due_at,line_items) VALUES($1,app_tenant_id(),$2,$3,$4,'open',$5,$6)",
      [
        invoiceId,
        sub.id,
        row.currency,
        row.amount_cents,
        start,
        JSON.stringify([{ description: row.name, quantity: 1, unitAmount: row.amount_cents }])
      ]
    );
    const ref =
      'hosted-' +
      createHash('sha256')
        .update(JSON.stringify([row.gateway, row.external_id]))
        .digest('hex');
    const posted = await allocate(c, null, invoiceId, row.amount_cents, ref, false, row.id);
    if (!posted.ok) throw new Error('Allocation failed');
    await c.query(
      "INSERT INTO audit_logs(tenant_id,action,target_type,target_id) VALUES(app_tenant_id(),'invoice.created','invoice',$1),(app_tenant_id(),'subscription.assigned','subscription',$2)",
      [invoiceId, sub.id]
    );
  }
  await c.query(
    'UPDATE billing_checkouts SET state=$2,invoice_id=$3,lease=NULL,updated_at=clock_timestamp() WHERE id=$1 AND tenant_id=app_tenant_id()',
    [row.id, state, invoiceId]
  );
  await audit(c, row.id, 'checkout.' + state);
}
export async function receiveCheckout(db: Database, g: HostedGateway, gateway: string, r: Request) {
  const raw = new Uint8Array(await r.arrayBuffer());
  if (raw.length > 65536) return reject('EVENT_TOO_LARGE', 413);
  let event;
  try {
    event = receipt.extend({ eventId: identifier }).parse(await g.verifyWebhook(raw, r.headers));
  } catch {
    return reject('INVALID_PAYMENT_EVENT', 400);
  }
  if (event.gateway !== gateway) return reject('INVALID_PAYMENT_EVENT', 400);
  const verified = event;
  try {
    const result = await transaction(db, event.tenantId, (c) =>
      recordVerifiedEvent(c, gateway, verified, raw, (e) => settle(c, e))
    );
    return reply({ result });
  } catch {
    return reject('PAYMENT_EVENT_REQUIRES_RECONCILIATION', 503);
  }
}

// Only the claim and commit hold locks. A lost worker can be replaced after its lease.
export async function processCheckout(
  db: Database,
  tenant: string,
  id: string,
  g: HostedGateway,
  gateway: string,
  user?: string
) {
  const lease = randomUUID();
  const claim = await transaction(db, tenant, async (c) => {
    const status = await tenantLock(c);
    const row = (
      await c.query(terms + ' AND b.id=$1 AND b.gateway=$2 FOR UPDATE OF b', [id, gateway])
    ).rows[0];
    if (!row || (user && row.owner_id !== user)) return reject('NOT_FOUND', 404);
    if (!['pending', 'creating'].includes(row.state)) return reply({ id, state: row.state });
    if (
      (user || row.state === 'creating') &&
      (!['active', 'trial'].includes(status) ||
        !(await owner(c, row.owner_id)) ||
        (await conflict(c)))
    )
      return reject('CHECKOUT_CONFLICT');
    const updated = await c.query(
      "UPDATE billing_checkouts SET lease=$2,attempts=attempts+1,next_at=clock_timestamp()+interval '1 minute' WHERE tenant_id=app_tenant_id() AND id=$1 AND (next_at<=clock_timestamp() OR ($3 AND lease IS NULL)) RETURNING id",
      [id, lease, !!user]
    );
    if (!updated.rows.length) return reply({ id, state: row.state }, 202);
    return row;
  });
  if (claim instanceof Response) return claim;
  const signal = AbortSignal.timeout(12000);
  try {
    if (!user && claim.external_id) {
      const event = receipt.parse(await g.reconcile(claim.external_id, signal));
      if (
        event.tenantId !== tenant ||
        event.checkoutId !== id ||
        event.externalId !== claim.external_id ||
        event.gateway !== gateway
      )
        throw new Error();
      await transaction(db, tenant, async (c) => {
        await settle(c, event);
        await c.query(
          "UPDATE billing_checkouts SET lease=NULL,next_at=clock_timestamp()+interval '5 minutes' WHERE tenant_id=app_tenant_id() AND id=$1 AND lease=$2",
          [id, lease]
        );
      });
      return reply({ id });
    }
    const session = await g.create(
      {
        tenantId: tenant,
        checkoutId: id,
        gateway,
        money: { currency: claim.currency, minorUnits: claim.amount_cents },
        interval: claim.billing_interval
      },
      signal
    );
    const url = new URL(session.url);
    if (
      !identifier.safeParse(session.externalId).success ||
      url.origin !== g.origin ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      (claim.external_id && claim.external_id !== session.externalId)
    )
      throw new Error();
    const saved = await transaction(db, tenant, async (c) => {
      await tenantLock(c);
      const changed = await c.query(
        "UPDATE billing_checkouts SET external_id=$3,state='pending',lease=NULL,updated_at=clock_timestamp(),next_at=clock_timestamp()+interval '5 minutes' WHERE tenant_id=app_tenant_id() AND id=$1 AND lease=$2 RETURNING id",
        [id, lease, session.externalId]
      );
      if (changed.rows.length && !claim.external_id) await audit(c, id, 'checkout.pending');
      return changed.rows.length;
    });
    return saved
      ? reply({ id, state: 'pending', ...(user ? { url: url.href } : {}) })
      : reject('CHECKOUT_CHANGED');
  } catch {
    return reject('CHECKOUT_RETRY_PENDING', 503);
  }
}
