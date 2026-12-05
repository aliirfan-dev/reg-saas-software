import type { ScopedClient } from '@rag/database';

export const effectiveStatus = `CASE
  WHEN s.status='past_due' AND s.renewed_from IS NOT NULL THEN CASE
    WHEN s.starts_at>instant.at THEN 'scheduled' WHEN s.ends_at<=instant.at THEN 'expired'
    WHEN s.grace_until>instant.at THEN 'renewal_grace' ELSE 'past_due' END
  WHEN s.status='active' AND s.cancel_at_end AND s.ends_at<=instant.at THEN 'cancelled'
  WHEN s.status <> 'active' THEN s.status::text
  WHEN s.starts_at > instant.at THEN 'scheduled'
  WHEN s.ends_at <= instant.at THEN 'expired'
  WHEN s.plan_id IS NULL THEN 'unassigned'
  ELSE 'active' END`;

export async function getEntitlement(client: ScopedClient, at?: Date | string) {
  const result = await client.query(
    `SELECT s.id,s.billing_interval,s.starts_at,s.ends_at,s.plan_id,s.cancel_at_end,s.renew_manually_billed,p.revision,p.currency,p.name AS plan_name,
       p.amount_cents,p.limits,${effectiveStatus} AS status
     FROM subscriptions s LEFT JOIN plan_terms p ON (p.plan_id,p.revision)=(s.plan_id,s.revision)
     CROSS JOIN (SELECT coalesce($1::timestamptz,statement_timestamp()) AS at) instant
     WHERE s.tenant_id=app_tenant_id()
     ORDER BY CASE WHEN s.status='cancelled' AND s.updated_at<s.starts_at THEN 1 ELSE 0 END,
       (s.starts_at IS NULL OR s.starts_at <= instant.at) DESC,
       CASE WHEN s.starts_at > instant.at THEN s.starts_at END ASC NULLS LAST,
       coalesce(s.starts_at,s.created_at) DESC,s.created_at DESC,s.id DESC LIMIT 1`,
    [at ?? null]
  );
  const subscription = result.rows[0] ?? null;
  return {
    subscription,
    allowed: subscription
      ? ['active', 'renewal_grace'].includes(subscription.status)
      : process.env.NODE_ENV !== 'production'
  };
}
