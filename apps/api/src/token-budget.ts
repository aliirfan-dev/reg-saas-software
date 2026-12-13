import { getEntitlement } from './billing/entitlements.js';
import { ProviderError } from '@rag/rag';
import { modelPricing } from './model-pricing.js';
import { requestContext } from './operations.js';
import type { Database, TenantScope, ScopedClient } from '@rag/database';

export async function periodConsumption(c: ScopedClient, id: string, at: string) {
  return (
    await c.query<{ used: string; requests: string; start: string; reserved: string }>(
      `SELECT period.start::text,
    (SELECT coalesce(sum(input_tokens::bigint+output_tokens),0) FROM usage_records WHERE tenant_id=app_tenant_id() AND created_at>=period.start)
    + (SELECT coalesce(sum(reserved_tokens),0) FROM token_reservations WHERE tenant_id=app_tenant_id() AND created_at>=period.start) AS used,
    (SELECT coalesce(sum(reserved_tokens),0)::text FROM token_reservations WHERE tenant_id=app_tenant_id() AND created_at>=period.start) AS reserved,
    (SELECT count(*) FROM usage_records WHERE tenant_id=app_tenant_id() AND created_at>=period.start)
    + (SELECT count(*) FROM token_reservations h WHERE h.tenant_id=app_tenant_id() AND h.created_at>=period.start AND NOT EXISTS (SELECT 1 FROM usage_records u WHERE u.tenant_id=h.tenant_id AND u.id=h.id)) AS requests
    FROM (SELECT coalesce(s.starts_at,date_trunc('month',$2::timestamptz)) AS start FROM subscriptions s WHERE s.tenant_id=app_tenant_id() AND s.id=$1) period`,
      [id, at]
    )
  ).rows[0]!;
}

export class TokenBudgetExceeded extends Error {
  constructor() {
    super('Subscription quota exceeded');
  }
}
type Meter = {
  kind: 'chat' | 'embedding';
  provider: string;
  model: string;
  chatbotId?: string;
  documentId?: string;
  agentRunId?: string;
};
type Hold = { id: string | null; remaining: number; authorizedAt: string };
export async function meteredProviderCall<T extends { inputTokens: number; outputTokens?: number }>(
  db: Database,
  scope: TenantScope,
  meter: Meter,
  inputAllowance: number,
  call: (maxOutput?: number) => Promise<T>
): Promise<T> {
  const estimate = modelPricing(process.env.PROVIDER_PRICING_USD_MICROS_PER_MILLION);
  const signal = requestContext.getStore()?.signal;
  signal?.throwIfAborted();
  const hold = await db.withTenantScope(scope, async (c): Promise<Hold> => {
    await c.query(
      "SELECT pg_advisory_xact_lock(hashtext(app_tenant_id()::text || ':provider-budget'))"
    );
    // The transaction may have waited across a period boundary for the budget lock.
    // Carry the database instant at full precision through authorization and settlement.
    const authorizedAt = (await c.query<{ at: string }>('SELECT statement_timestamp()::text AS at'))
      .rows[0]!.at;
    const { subscription: plan, allowed } = await getEntitlement(c, authorizedAt);
    if (!allowed) throw new TokenBudgetExceeded();

    const limit = plan?.limits?.tokens;
    const requestLimit = plan?.limits?.requests;
    if (!plan || (limit === undefined && requestLimit === undefined))
      return { id: null, remaining: Infinity, authorizedAt };
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
      throw new TokenBudgetExceeded();
    const totals = await periodConsumption(c, plan.id, authorizedAt);
    if (requestLimit !== undefined && Number(totals.requests) >= requestLimit)
      throw new TokenBudgetExceeded();
    const remaining = (limit ?? Infinity) - Number(totals.used);
    if (remaining < inputAllowance + (meter.kind === 'chat' ? 1 : 0) || remaining < 1)
      throw new TokenBudgetExceeded();
    const reservation = await c.query(
      'INSERT INTO token_reservations(tenant_id,reserved_tokens,created_at) VALUES(app_tenant_id(),$1,$2) RETURNING id',
      [Number.isFinite(remaining) ? remaining : 0, authorizedAt]
    );
    return { id: reservation.rows[0]!.id, remaining, authorizedAt };
  });
  if (signal?.aborted) {
    if (hold.id)
      await db.withTenantScope(scope, (c) =>
        c.query('DELETE FROM token_reservations WHERE id=$1 AND tenant_id=app_tenant_id()', [
          hold.id
        ])
      );
    signal.throwIfAborted();
  }
  // After dispatch, finish reconciling the real receipt even if the socket closes.
  let result: T;
  const providerStartedAt = performance.now();
  let providerDurationMs: number | undefined;
  const finishProviderTiming = () =>
    Math.min(2147483647, Math.max(0, Math.round(performance.now() - providerStartedAt)));
  try {
    result = await call(
      Number.isFinite(hold.remaining) && meter.kind === 'chat'
        ? hold.remaining - inputAllowance
        : undefined
    );
    providerDurationMs = finishProviderTiming();
    if (
      !Number.isSafeInteger(result.inputTokens) ||
      result.inputTokens < 0 ||
      !Number.isSafeInteger(result.outputTokens ?? 0) ||
      (result.outputTokens ?? 0) < 0
    )
      throw new Error('Unconfirmed provider usage');
  } catch (error) {
    providerDurationMs ??= finishProviderTiming();
    // Without a receipt a timeout may already have incurred a charge. Keep the hold.
    await db.withTenantScope(scope, (c) =>
      c.query(
        "INSERT INTO usage_records(id,tenant_id,chatbot_id,document_id,kind,outcome,provider,model,failure_code,created_at,duration_ms,agent_run_id) VALUES(COALESCE($6::uuid,gen_random_uuid()),app_tenant_id(),$1,$2,$3,'failed',$4,$5,$7,$8,$9,$10)",
        [
          meter.chatbotId ?? null,
          meter.documentId ?? null,
          meter.kind,
          meter.provider,
          meter.model,
          hold.id,
          error instanceof ProviderError && error.status === 429
            ? 'PROVIDER_RATE_LIMITED'
            : 'USAGE_UNCONFIRMED',
          hold.authorizedAt,
          providerDurationMs,
          meter.agentRunId ?? null
        ]
      )
    );
    throw error;
  }
  await db.withTenantScope(scope, async (c) => {
    await c.query(
      "SELECT pg_advisory_xact_lock(hashtext(app_tenant_id()::text || ':provider-budget'))"
    );
    await c.query(
      "INSERT INTO usage_records(tenant_id,chatbot_id,document_id,kind,outcome,provider,model,input_tokens,output_tokens,created_at,duration_ms,agent_run_id,estimated_cost_micros) VALUES(app_tenant_id(),$1,$2,$3,'succeeded',$4,$5,$6,$7,$8,$9,$10,$11)",
      [
        meter.chatbotId ?? null,
        meter.documentId ?? null,
        meter.kind,
        meter.provider,
        meter.model,
        result.inputTokens,
        result.outputTokens ?? 0,
        hold.authorizedAt,
        providerDurationMs,
        meter.agentRunId ?? null,
        (estimate(meter, result.inputTokens, result.outputTokens ?? 0) ?? 0n).toString()
      ]
    );
    if (hold.id)
      await c.query('DELETE FROM token_reservations WHERE id=$1 AND tenant_id=app_tenant_id()', [
        hold.id
      ]);
  });
  if (result.inputTokens + (result.outputTokens ?? 0) > hold.remaining)
    throw new TokenBudgetExceeded();
  return result;
}
