import { ProviderError } from '@rag/rag';
import { requestContext } from './operations.js';
import type { Database, TenantScope } from '@rag/database';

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
};
type Hold = { id: string; remaining: number };
export async function meteredProviderCall<T extends { inputTokens: number; outputTokens?: number }>(
  db: Database,
  scope: TenantScope,
  meter: Meter,
  inputAllowance: number,
  call: (maxOutput?: number) => Promise<T>
): Promise<T> {
  const signal = requestContext.getStore()?.signal;
  signal?.throwIfAborted();
  const hold = await db.withTenantScope(scope, async (c) => {
    await c.query(
      "SELECT pg_advisory_xact_lock(hashtext(app_tenant_id()::text || ':provider-budget'))"
    );
    const {
      rows: [plan]
    } = await c.query(
      'SELECT s.status,s.starts_at,s.ends_at,p.id as plan_id,p.limits FROM subscriptions s LEFT JOIN plans p ON p.id=s.plan_id WHERE s.tenant_id=app_tenant_id() ORDER BY s.created_at DESC LIMIT 1'
    );
    if (!plan) {
      if (process.env.NODE_ENV === 'production') throw new TokenBudgetExceeded();
      return;
    }
    if (
      !plan.plan_id ||
      plan.status !== 'active' ||
      (plan.starts_at && new Date(plan.starts_at) > new Date()) ||
      (plan.ends_at && new Date(plan.ends_at) <= new Date())
    )
      throw new TokenBudgetExceeded();
    const limit = plan.limits?.tokens;
    const requestLimit = plan.limits?.requests;
    if (limit === undefined && requestLimit === undefined) return;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
      throw new TokenBudgetExceeded();
    const totals = await c.query(
      `SELECT
      (SELECT coalesce(sum(input_tokens::bigint+output_tokens),0) FROM usage_records WHERE tenant_id=app_tenant_id() AND created_at>=period.start)
    + (SELECT coalesce(sum(reserved_tokens),0) FROM token_reservations WHERE tenant_id=app_tenant_id() AND created_at>=period.start) AS used,
   (SELECT count(*) FROM usage_records WHERE tenant_id=app_tenant_id() AND created_at>=period.start)
    + (SELECT count(*) FROM token_reservations h WHERE h.tenant_id=app_tenant_id() AND h.created_at>=period.start AND NOT EXISTS (SELECT 1 FROM usage_records u WHERE u.tenant_id=h.tenant_id AND u.id=h.id)) AS requests
    FROM (SELECT coalesce($1::timestamptz,date_trunc('month',now())) AS start) period`,
      [plan.starts_at]
    );
    if (requestLimit !== undefined && Number(totals.rows[0]!.requests) >= requestLimit)
      throw new TokenBudgetExceeded();
    const remaining = (limit ?? Infinity) - Number(totals.rows[0]!.used);
    if (remaining < inputAllowance + (meter.kind === 'chat' ? 1 : 0) || remaining < 1)
      throw new TokenBudgetExceeded();
    const reservation = await c.query(
      'INSERT INTO token_reservations(tenant_id,reserved_tokens) VALUES(app_tenant_id(),$1) RETURNING id',
      [Number.isFinite(remaining) ? remaining : 0]
    );
    return { id: reservation.rows[0]!.id, remaining } as Hold;
  });
  if (signal?.aborted) {
    if (hold)
      await db.withTenantScope(scope, (c) =>
        c.query('DELETE FROM token_reservations WHERE id=$1 AND tenant_id=app_tenant_id()', [
          hold.id
        ])
      );
    signal.throwIfAborted();
  }
  // After dispatch, finish reconciling the real receipt even if the socket closes.
  let result: T;
  try {
    result = await call(
      hold && Number.isFinite(hold.remaining) && meter.kind === 'chat'
        ? hold.remaining - inputAllowance
        : undefined
    );
    if (
      !Number.isSafeInteger(result.inputTokens) ||
      result.inputTokens < 0 ||
      !Number.isSafeInteger(result.outputTokens ?? 0) ||
      (result.outputTokens ?? 0) < 0
    )
      throw new Error('Unconfirmed provider usage');
  } catch (error) {
    // Without a receipt a timeout may already have incurred a charge. Keep the hold.
    await db.withTenantScope(scope, (c) =>
      c.query(
        "INSERT INTO usage_records(id,tenant_id,chatbot_id,document_id,kind,outcome,provider,model,failure_code,created_at) VALUES(COALESCE($6::uuid,gen_random_uuid()),app_tenant_id(),$1,$2,$3,'failed',$4,$5,$7,COALESCE((SELECT created_at FROM token_reservations WHERE id=$6 AND tenant_id=app_tenant_id()),now()))",
        [
          meter.chatbotId ?? null,
          meter.documentId ?? null,
          meter.kind,
          meter.provider,
          meter.model,
          hold?.id ?? null,
          error instanceof ProviderError && error.status === 429
            ? 'PROVIDER_RATE_LIMITED'
            : 'USAGE_UNCONFIRMED'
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
      "INSERT INTO usage_records(tenant_id,chatbot_id,document_id,kind,outcome,provider,model,input_tokens,output_tokens,created_at) VALUES(app_tenant_id(),$1,$2,$3,'succeeded',$4,$5,$6,$7,COALESCE((SELECT created_at FROM token_reservations WHERE id=$8 AND tenant_id=app_tenant_id()),now()))",
      [
        meter.chatbotId ?? null,
        meter.documentId ?? null,
        meter.kind,
        meter.provider,
        meter.model,
        result.inputTokens,
        result.outputTokens ?? 0,
        hold?.id ?? null
      ]
    );
    if (hold)
      await c.query('DELETE FROM token_reservations WHERE id=$1 AND tenant_id=app_tenant_id()', [
        hold.id
      ]);
  });
  if (hold && result.inputTokens + (result.outputTokens ?? 0) > hold.remaining)
    throw new TokenBudgetExceeded();
  return result;
}
