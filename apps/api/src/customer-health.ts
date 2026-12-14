import type { ScopedClient } from '@rag/database';
import { getEntitlement } from './billing/entitlements.js';
import { periodConsumption } from './token-budget.js';

export async function capacitySummary(c: ScopedClient) {
  const { summary } = await capacitySnapshot(c);
  return summary;
}
async function capacitySnapshot(c: ScopedClient) {
  const at = (await c.query('SELECT statement_timestamp()::text AS at')).rows[0]!.at;
  const { subscription, allowed } = await getEntitlement(c, at);
  const period = subscription ? await periodConsumption(c, subscription.id, at) : null;
  const inventory = (
    await c.query(`SELECT (SELECT count(*) FROM chatbots WHERE tenant_id=app_tenant_id()) AS chatbots,
 count(*) AS documents,coalesce(sum(byte_size),0)::text AS "storageBytes" FROM documents WHERE tenant_id=app_tenant_id() AND deleted_at IS NULL`)
  ).rows[0]!;
  const measured: Record<string, string | null> = {
    ...inventory,
    requests: period?.requests ?? null,
    tokens: period?.used ?? null
  };
  const resources = ['chatbots', 'documents', 'storageBytes', 'requests', 'tokens'].map(
    (resource) => {
      const used = measured[resource] ?? null;
      const configured = subscription?.limits?.[resource];
      const limit = Number.isSafeInteger(configured) && configured >= 0 ? configured : null;
      const available = used !== null && limit !== null ? BigInt(limit) - BigInt(used) : null;
      return {
        resource,
        used,
        limit,
        remaining: !allowed
          ? '0'
          : available === null
            ? null
            : String(available > 0n ? available : 0n)
      };
    }
  );
  return {
    subscriptionId: subscription?.id,
    summary: {
      allowed,
      asOf: at,
      periodStart: period?.start ?? null,
      periodEnd: subscription?.ends_at ?? null,
      reservedTokens: period?.reserved ?? null,
      resources
    }
  };
}

const quotaActions: Record<string, string> = {
  chatbots: 'quota.chatbots_reached',
  documents: 'quota.documents_reached',
  storageBytes: 'quota.storage_reached',
  requests: 'quota.requests_reached',
  tokens: 'quota.tokens_reached'
};

// Observe once per events tick, never on the provider request path.
export async function queueQuotaEvents(c: ScopedClient) {
  const subscriptions = await c.query<{ event_type: string }>(
    "SELECT DISTINCT s.event_type FROM webhook_subscriptions s JOIN tenants t ON t.id=s.tenant_id JOIN tenant_memberships m ON m.tenant_id=s.tenant_id AND m.user_id=s.owner_id JOIN users u ON u.id=m.user_id WHERE s.tenant_id=app_tenant_id() AND s.enabled AND s.event_type=ANY($1::text[]) AND t.status IN ('active','trial') AND m.status='active' AND m.role='client_owner' AND u.status='active'",
    [Object.values(quotaActions)]
  );
  if (!subscriptions.rows.length) return;
  const interested = new Set(subscriptions.rows.map((s) => s.event_type));
  const { summary: capacity, subscriptionId } = await capacitySnapshot(c);
  if (!capacity.allowed || !capacity.periodStart) return;
  const reached = capacity.resources.flatMap(({ resource, limit, used }) => {
    const action = quotaActions[resource];
    return action &&
      interested.has(action) &&
      limit !== null &&
      limit > 0 &&
      used !== null &&
      BigInt(used) >= BigInt(limit)
      ? [action]
      : [];
  });
  if (!reached.length) return;
  if (!subscriptionId) return;
  await c.query(
    `INSERT INTO audit_logs(tenant_id,action,target_type,target_id,metadata)
 SELECT app_tenant_id(),action,'quota_period',$1,jsonb_build_object('period',extract(epoch from $2::timestamptz)::text)
 FROM unnest($3::text[]) action ORDER BY action ON CONFLICT DO NOTHING`,
    [subscriptionId, capacity.periodStart, reached]
  );
}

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

export async function ownerObservations(c: ScopedClient, at: string) {
  const counts = (
    await c.query(
      `SELECT count(*) FILTER(WHERE entered_at >= $1::timestamptz-interval '30 days') AS sessions,
count(*) FILTER(WHERE entered_at < $1::timestamptz-interval '30 days') AS previous,max(entered_at) AS last
FROM workspace_entries WHERE tenant_id=app_tenant_id() AND entered_at >= $1::timestamptz-interval '60 days' AND entered_at < $1`,
      [at]
    )
  ).rows[0]!;
  const series = (
    await c.query(
      `SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day,kind,count(*)::int AS samples,
round(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms))::int AS median,
round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms))::int AS p95
FROM usage_records WHERE tenant_id=app_tenant_id() AND outcome='succeeded' AND duration_ms IS NOT NULL
AND created_at >= ((($1::timestamptz AT TIME ZONE 'UTC')::date-6)::timestamp AT TIME ZONE 'UTC') AND created_at < $1
GROUP BY 1,2 ORDER BY 1 DESC,2`,
      [at]
    )
  ).rows;
  return { ...counts, series };
}
