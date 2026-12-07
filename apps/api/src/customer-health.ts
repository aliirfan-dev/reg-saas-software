import type { ScopedClient } from '@rag/database';
import { getEntitlement } from './billing/entitlements.js';

export async function customerHealth(c: ScopedClient) {
  const asOf = (await c.query<{ at: string }>('SELECT statement_timestamp()::text AS at')).rows[0]!
    .at;
  const row = (
    await c.query(
      `WITH cutoffs AS (SELECT $1::timestamptz AS at, $1::timestamptz-interval '30 days' AS recent),
 usage AS (SELECT count(*) FILTER(WHERE created_at>=recent) AS requests,
 count(*) FILTER(WHERE created_at<recent) AS prior_requests,
 count(*) FILTER(WHERE created_at>=recent AND outcome='failed') AS failures,
 coalesce(sum(input_tokens::bigint+output_tokens) FILTER(WHERE created_at>=recent),0) AS recorded_tokens
 FROM cutoffs,usage_records WHERE tenant_id=app_tenant_id() AND created_at>=at-interval '60 days' AND created_at<at)
 SELECT usage.*, (SELECT count(*) FROM chatbots WHERE tenant_id=app_tenant_id() AND is_active) AS enabled_bots,
 (SELECT count(*) FROM chatbots WHERE tenant_id=app_tenant_id() AND NOT is_active) AS disabled_bots,
 (SELECT count(*) FROM support_tickets WHERE tenant_id=app_tenant_id() AND status NOT IN ('resolved','closed')) AS open_cases,
 (SELECT count(*) FROM support_tickets WHERE tenant_id=app_tenant_id() AND status='escalated') AS escalated_cases,
 f.ratings,f.mean_rating FROM usage CROSS JOIN
 (SELECT count(*) AS ratings,round(avg(rating),2) AS mean_rating FROM support_feedback,cutoffs WHERE tenant_id=app_tenant_id() AND created_at>=recent AND created_at<at) f`,
      [asOf]
    )
  ).rows[0]!;
  const { subscription } = await getEntitlement(c, asOf);
  return {
    asOf,
    ...row,
    subscriptionStatus: subscription?.status ?? 'unassigned',
    periodEndsAt: subscription?.ends_at ?? null
  };
}
