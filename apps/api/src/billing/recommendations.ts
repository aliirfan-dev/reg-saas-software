import type { ScopedClient } from '@rag/database';
import { getEntitlement } from './entitlements.js';

const resources = ['chatbots', 'documents', 'storageBytes', 'requests', 'tokens'] as const;
type Resource = (typeof resources)[number];
type Limits = Partial<Record<Resource, number>>;
type Offer = {
  revision: number;
  id: string;
  name: string;
  amount_cents: number;
  billing_interval: string;
  currency: string;
  limits: Limits;
};
export async function comparePlans(c: ScopedClient, params: URLSearchParams) {
  const currency = params.get('currency'),
    interval = params.get('interval');
  if (!currency || !/^[A-Z]{3}$/.test(currency) || !['monthly', 'yearly'].includes(interval ?? ''))
    return Response.json({ error: 'INVALID_PLAN_QUERY' }, { status: 400 });
  const requirements: Limits = {};
  for (const key of resources) {
    const raw = params.get(key);
    if (raw !== null && (!/^\d{1,15}$/.test(raw) || !Number.isSafeInteger(Number(raw))))
      return Response.json({ error: 'INVALID_PLAN_QUERY' }, { status: 400 });
    if (raw !== null) requirements[key] = Number(raw);
  }
  const measured = (
    await c.query(
      `SELECT (SELECT count(*) FROM chatbots WHERE tenant_id=app_tenant_id()) AS chatbots,
 (SELECT count(*) FROM documents WHERE tenant_id=app_tenant_id() AND deleted_at IS NULL) AS documents,
 (SELECT coalesce(sum(byte_size),0) FROM documents WHERE tenant_id=app_tenant_id() AND deleted_at IS NULL) AS "storageBytes",
 count(*) AS requests,coalesce(sum(input_tokens::bigint+output_tokens),0) AS tokens FROM usage_records WHERE tenant_id=app_tenant_id()
 AND created_at>=statement_timestamp()-CASE WHEN $1='monthly' THEN interval '1 month' ELSE interval '1 year' END`,
      [interval]
    )
  ).rows[0]!;
  // Compare only like-for-like currencies and billing intervals. Usage is a trailing observation, not a forecast.
  const fits = (o: Offer) =>
    resources.every(
      (k) =>
        o.limits[k] === undefined ||
        (Number.isSafeInteger(o.limits[k]) &&
          BigInt(o.limits[k]!) >= BigInt(measured[k]) &&
          o.limits[k]! >= (requirements[k] ?? 0))
    );
  const offers = (
    await c.query<Offer>(
      'SELECT id,name,amount_cents,billing_interval,currency,limits,(SELECT max(revision) FROM plan_terms WHERE plan_id=plans.id) AS revision FROM plans WHERE is_active AND billing_interval=$1 AND currency=$2 ORDER BY amount_cents,name,id',
      [interval, currency]
    )
  ).rows;
  const { subscription } = await getEntitlement(c);
  const current =
    subscription &&
    ['active', 'renewal_grace'].includes(subscription.status) &&
    subscription.currency === currency &&
    subscription.billing_interval === interval
      ? {
          id: subscription.plan_id,
          revision: subscription.revision,
          name: subscription.plan_name,
          amount_cents: subscription.amount_cents,
          billing_interval: interval!,
          currency,
          limits: subscription.limits
        }
      : null;
  const available = offers.find(fits),
    currentFits = current ? fits(current) : false;
  const keep =
    currentFits && current && (!available || current.amount_cents <= available.amount_cents);
  return Response.json(
    {
      measured,
      requirements,
      currentFits,
      recommendation: keep ? current : (available ?? null),
      decision: keep ? 'keep_current' : available ? 'eligible_plan' : 'no_match',
      offers: offers.map((o) => ({
        ...o,
        fits: fits(o),
        shortfalls: resources.filter(
          (k) =>
            o.limits[k] !== undefined &&
            (!Number.isSafeInteger(o.limits[k]) ||
              BigInt(o.limits[k]!) < BigInt(measured[k]) ||
              o.limits[k]! < (requirements[k] ?? 0))
        )
      }))
    },
    { headers: { 'cache-control': 'private, no-store' } }
  );
}
