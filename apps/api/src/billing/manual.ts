import { createHash } from 'node:crypto';
import type { Database, ScopedClient, TenantScope } from '@rag/database';
import { z } from 'zod';
import { renewalPeriod } from '../billing-input.js';

const json = (value: unknown, status = 200) => Response.json(value, { status });
export const conflict = (error: string) => json({ error }, 409);
export async function billingWrite(
  db: Database,
  scope: TenantScope,
  r: Request,
  payload: unknown,
  execute: (c: ScopedClient) => Promise<Response>
) {
  const key = r.headers.get('idempotency-key');
  if (key !== null && !z.uuid().safeParse(key).success)
    return json({ error: 'INVALID_IDEMPOTENCY_KEY' }, 400);
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([r.method, new URL(r.url).pathname, payload]))
    .digest('hex');
  return db.withTenantScope(scope, async (c) => {
    if (!(await c.query('SELECT id FROM tenants WHERE id=app_tenant_id() FOR UPDATE')).rows.length)
      return json({ error: 'NOT_FOUND' }, 404);
    if (key) {
      const prior = (
        await c.query(
          'SELECT fingerprint,response FROM billing_commands WHERE tenant_id=app_tenant_id() AND command_id=$1',
          [key]
        )
      ).rows[0];
      if (prior)
        return prior.fingerprint === fingerprint
          ? json(prior.response.body, prior.response.status)
          : conflict('IDEMPOTENCY_CONFLICT');
    }
    const response = await execute(c);
    if (key && response.ok)
      await c.query(
        'INSERT INTO billing_commands(tenant_id,command_id,fingerprint,response) VALUES(app_tenant_id(),$1,$2,$3)',
        [key, fingerprint, { body: await response.clone().json(), status: response.status }]
      );
    return response;
  });
}

async function audit(
  c: ScopedClient,
  user: string | null,
  action: string,
  type: string,
  id: string,
  metadata: object = {}
) {
  await c.query(
    'INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id,metadata) VALUES(app_tenant_id(),$1,$2,$3,$4,$5)',
    [user, action, type, id, metadata]
  );
}

export async function allocate(
  c: ScopedClient,
  user: string | null,
  id: string,
  amount: number,
  reference: string | undefined,
  credit: boolean,
  key: string | null
) {
  const invoice = (
    await c.query('SELECT * FROM invoices WHERE tenant_id=app_tenant_id() AND id=$1 FOR UPDATE', [
      id
    ])
  ).rows[0];
  if (!invoice || invoice.status !== 'open') return conflict('INVOICE_NOT_PAYABLE');
  const { outstanding_cents: balance } = (
    await c.query(
      'SELECT outstanding_cents FROM billing_balances WHERE tenant_id=app_tenant_id() AND id=$1',
      [id]
    )
  ).rows[0]!;
  if (amount > balance || (!invoice.currency && (credit || amount !== balance)))
    return conflict('INVOICE_NOT_PAYABLE');
  if (invoice.currency && (!key || !reference))
    return json({ error: 'REFERENCE_AND_IDEMPOTENCY_KEY_REQUIRED' }, 400);
  if (
    invoice.currency &&
    !credit &&
    (
      await c.query(
        'SELECT id FROM payment_records WHERE tenant_id=app_tenant_id() AND reference=$1',
        [reference]
      )
    ).rows.length
  )
    return conflict('DUPLICATE_PAYMENT_REFERENCE');
  const entry = (
    await c.query(
      credit
        ? 'INSERT INTO billing_credits(tenant_id,invoice_id,amount_cents,reason,actor_user_id) VALUES(app_tenant_id(),$1,$2,$3,$4) RETURNING id,amount_cents,created_at'
        : 'INSERT INTO payment_records(tenant_id,invoice_id,amount_cents,reference,recorded_by) VALUES(app_tenant_id(),$1,$2,$3,$4) RETURNING id,amount_cents,reference,created_at',
      [id, amount, reference ?? null, user]
    )
  ).rows[0]!;
  if (amount === balance) {
    const credited =
      credit ||
      (
        await c.query(
          'SELECT id FROM billing_credits WHERE tenant_id=app_tenant_id() AND invoice_id=$1 LIMIT 1',
          [id]
        )
      ).rows.length > 0;
    await c.query(
      "UPDATE invoices SET status=$2,paid_at=CASE WHEN $2='paid' THEN now() ELSE NULL END WHERE tenant_id=app_tenant_id() AND id=$1",
      [id, credited ? 'settled_with_credit' : 'paid']
    );
    const reinstated = await c.query(
      "UPDATE subscriptions SET status='active',updated_at=now() WHERE tenant_id=app_tenant_id() AND id=$1 AND renewal_invoice_id=$2 AND status='past_due' RETURNING id",
      [invoice.subscription_id, id]
    );
    if (reinstated.rows.length)
      await audit(c, user, 'subscription.settled', 'subscription', invoice.subscription_id, {
        invoiceId: id
      });
  }
  await audit(c, user, credit ? 'invoice.credited' : 'payment.recorded', 'invoice', id, {
    entryId: entry.id,
    amountMinor: amount,
    currency: invoice.currency
  });
  return json(entry, 201);
}

export const lifecycleInput = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('enable-renewal-invoicing'),
    graceDays: z.number().int().min(0).max(366)
  }),
  z.strictObject({
    action: z.literal('renew'),
    graceDays: z.number().int().min(0).max(366).default(0)
  }),
  z.strictObject({
    action: z.enum([
      'cancel-now',
      'cancel-at-end',
      'suspend',
      'resume',
      'disable-renewal-invoicing'
    ])
  })
]);
export async function changeTerm(
  c: ScopedClient,
  user: string | null,
  id: string,
  input: z.infer<typeof lifecycleInput>
) {
  const term = (
    await c.query(
      `SELECT s.*,t.name,t.amount_cents,t.currency FROM subscriptions s LEFT JOIN plan_terms t ON (t.plan_id,t.revision)=(s.plan_id,s.revision)
 WHERE s.tenant_id=app_tenant_id() AND s.id=$1 FOR UPDATE OF s`,
      [id]
    )
  ).rows[0];
  if (!term) return json({ error: 'NOT_FOUND' }, 404);
  if (input.action === 'enable-renewal-invoicing' || input.action === 'disable-renewal-invoicing') {
    const enabled = input.action === 'enable-renewal-invoicing';
    if (
      enabled &&
      (term.status !== 'active' || term.cancel_at_end || !term.ends_at || !term.currency)
    )
      return conflict('TERM_NOT_RENEWABLE');
    await c.query(
      'UPDATE subscriptions SET renew_manually_billed=$2,renewal_grace_days=$3 WHERE tenant_id=app_tenant_id() AND id=$1',
      [id, enabled, enabled ? input.graceDays : 0]
    );
    await audit(c, user, 'subscription.' + input.action, 'subscription', id);
    return json({ id, enabled });
  }
  if (input.action === 'renew') {
    if (
      !term.currency ||
      !term.ends_at ||
      !term.billing_interval ||
      term.status !== 'active' ||
      term.cancel_at_end
    )
      return conflict('TERM_NOT_RENEWABLE');
    const start = new Date(term.ends_at);
    const { end, anchor } = renewalPeriod(
      start,
      term.billing_interval,
      term.starts_at ? new Date(term.starts_at) : null,
      term.renewal_anchor_day
    );
    if (
      (
        await c.query(
          `SELECT id FROM subscriptions WHERE tenant_id=app_tenant_id() AND id<>$1 AND
     (renewed_from=$1 OR starts_at=$2 OR (status NOT IN ('cancelled','deleting') AND (starts_at IS NULL OR starts_at<$3) AND (ends_at IS NULL OR ends_at>$2))) LIMIT 1`,
          [id, start, end]
        )
      ).rows.length
    )
      return conflict('RENEWAL_CONFLICT');
    const sub = (
      await c.query(
        `INSERT INTO subscriptions(tenant_id,plan_id,revision,billing_interval,status,starts_at,ends_at,renewed_from,grace_until,renew_manually_billed,renewal_grace_days,renewal_anchor_day)
     VALUES(app_tenant_id(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [
          term.plan_id,
          term.revision,
          term.billing_interval,
          term.amount_cents ? 'past_due' : 'active',
          start,
          end,
          id,
          new Date(start.getTime() + input.graceDays * 86400000),
          term.renew_manually_billed,
          input.graceDays,
          anchor
        ]
      )
    ).rows[0]!;
    const items = [{ description: term.name, quantity: 1, unitAmount: term.amount_cents }];
    const invoice = (
      await c.query(
        `INSERT INTO invoices(tenant_id,subscription_id,currency,amount_cents,status,due_at,line_items)
    VALUES(app_tenant_id(),$1,$2,$3,$4,$5,$6) RETURNING id`,
        [
          sub.id,
          term.currency,
          term.amount_cents,
          term.amount_cents ? 'open' : 'settled_zero',
          start,
          JSON.stringify(items)
        ]
      )
    ).rows[0]!;
    await c.query(
      'UPDATE subscriptions SET renewal_invoice_id=$2 WHERE tenant_id=app_tenant_id() AND id=$1',
      [sub.id, invoice.id]
    );
    await audit(c, user, 'invoice.created', 'invoice', invoice.id);
    if (!term.amount_cents)
      await audit(c, user, 'invoice.zero_balance_settled', 'invoice', invoice.id);
    await audit(c, user, 'subscription.renewed', 'subscription', sub.id, {
      previous: id,
      invoiceId: invoice.id
    });
    return json({ id: sub.id, invoiceId: invoice.id }, 201);
  }
  if (term.status === 'cancelled' || term.status === 'deleting') return conflict('TERM_CLOSED');
  if (
    (input.action === 'cancel-at-end' && !term.ends_at) ||
    (['cancel-now', 'cancel-at-end'].includes(input.action) &&
      (
        await c.query(
          "SELECT id FROM subscriptions WHERE renewed_from=$1 AND tenant_id=app_tenant_id() AND status<>'cancelled'",
          [id]
        )
      ).rows.length)
  )
    return conflict('RENEWAL_CONFLICT');
  if (input.action === 'resume' && term.status !== 'suspended')
    return conflict('TERM_NOT_SUSPENDED');
  let status = term.status,
    suspendedFrom = term.suspended_from;
  if (input.action === 'cancel-now') {
    status = 'cancelled';
    suspendedFrom = null;
  } else if (input.action === 'suspend') {
    if (term.status === 'suspended') return json({ id, status });
    suspendedFrom = term.status;
    status = 'suspended';
  } else if (input.action === 'resume') {
    if (!suspendedFrom) return conflict('SUSPENSION_REQUIRES_REVIEW');
    status = suspendedFrom;
    if (term.renewal_invoice_id) {
      const bill = (
        await c.query('SELECT status FROM invoices WHERE tenant_id=app_tenant_id() AND id=$1', [
          term.renewal_invoice_id
        ])
      ).rows[0];
      if (!bill) return conflict('RENEWAL_INVOICE_REQUIRES_REVIEW');
      status = ['paid', 'settled_zero', 'settled_with_credit'].includes(bill.status)
        ? 'active'
        : 'past_due';
    }
    suspendedFrom = null;
  }
  await c.query(
    'UPDATE subscriptions SET status=$2,cancel_at_end=cancel_at_end OR $3,suspended_from=$4,updated_at=clock_timestamp() WHERE tenant_id=app_tenant_id() AND id=$1',
    [id, status, input.action === 'cancel-at-end', suspendedFrom]
  );
  await audit(c, user, 'subscription.' + input.action, 'subscription', id, {
    previous: term.status,
    status
  });
  return json({ id, status });
}

export async function recordIssue(c: ScopedClient, user: string, invoice: string, reason: string) {
  const entry = (
    await c.query(
      `INSERT INTO billing_payment_issues(tenant_id,invoice_id,reason,recorded_by)
 SELECT tenant_id,id,$2,$3 FROM invoices WHERE id=$1 AND tenant_id=app_tenant_id() AND status='open' RETURNING id`,
      [invoice, reason, user]
    )
  ).rows[0];
  if (!entry) return conflict('INVOICE_NOT_PAYABLE');
  await audit(c, user, 'payment.unconfirmed', 'invoice', invoice, { issueId: entry.id, reason });
  return json(entry, 201);
}
