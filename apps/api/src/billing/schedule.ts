import type { Database } from '@rag/database';
import { changeTerm } from './manual.js';
import { gatewayId, processCheckout, type HostedGateway } from './checkout.js';

// One bounded transaction per tenant. Tenant writes use the same tenant-row lock as the API.
export async function processBillingSchedule(
  db: Database,
  noticeDays: number,
  checkout?: HostedGateway
) {
  const gateway = gatewayId(checkout, process.env.NODE_ENV === 'production');
  if (checkout && !gateway) throw new Error('Billing gateway environment mismatch');
  if (!Number.isInteger(noticeDays) || noticeDays < 0 || noticeDays > 366)
    throw new Error('Invalid billing notice window');
  let cursor: string | null = null,
    renewed = 0,
    conflicts = 0;
  for (;;) {
    const page: { rows: { id: string }[] } = await db.query<{ id: string }>(
      "SELECT id FROM tenants WHERE ($1::uuid IS NULL OR id>$1) AND status IN ('active','trial') ORDER BY id LIMIT 100",
      [cursor]
    );
    if (!page.rows.length) break;
    for (const { id } of page.rows) {
      if (checkout && gateway) {
        const due = await db.withTransaction(async (c) => {
          await c.query("SELECT set_config('app.tenant_id',$1,true)", [id]);
          return (
            await c.query(
              "SELECT id FROM billing_checkouts WHERE tenant_id=app_tenant_id() AND gateway=$1 AND state IN ('creating','pending') AND next_at<=clock_timestamp()",
              [gateway]
            )
          ).rows[0];
        });
        if (due && !(await processCheckout(db, id, due.id, checkout, gateway)).ok) conflicts++;
      }
      await db.withTransaction(async (c) => {
        await c.query("SELECT set_config('app.tenant_id',$1,true)", [id]);
        if (
          !(
            await c.query(
              "SELECT id FROM tenants WHERE id=app_tenant_id() AND status IN ('active','trial') FOR UPDATE"
            )
          ).rows.length
        )
          return;
        await c.query(
          `INSERT INTO billing_notices(tenant_id,kind,target_id)
      SELECT tenant_id,'renewal_due',id FROM subscriptions WHERE tenant_id=app_tenant_id() AND status='active'
      AND renew_manually_billed AND NOT cancel_at_end AND ends_at>now() AND ends_at<=now()+$1::int*interval '1 day'
      ON CONFLICT DO NOTHING`,
          [noticeDays]
        );
        const due =
          await c.query(`SELECT s.id,s.renewal_grace_days FROM subscriptions s WHERE s.tenant_id=app_tenant_id()
      AND s.renew_manually_billed AND NOT s.cancel_at_end AND s.status='active' AND s.ends_at<=now()
      AND NOT EXISTS(SELECT FROM subscriptions successor WHERE successor.tenant_id=s.tenant_id
        AND (successor.renewed_from=s.id OR successor.starts_at>=s.ends_at))
      ORDER BY s.ends_at DESC LIMIT 1`);
        if (due.rows[0]) {
          const result = await changeTerm(c, null, due.rows[0].id, {
            action: 'renew',
            graceDays: due.rows[0].renewal_grace_days
          });
          if (result.ok) renewed++;
          else conflicts++;
        }
        await c.query(`INSERT INTO billing_notices(tenant_id,kind,target_id) SELECT tenant_id,'invoice_overdue',id
      FROM invoices WHERE tenant_id=app_tenant_id() AND status='open' AND due_at<now() ON CONFLICT DO NOTHING`);
      });
      cursor = id;
    }
  }
  return { renewed, conflicts };
}
