import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Database, TenantScope } from '@rag/database';
import type { Redis } from 'ioredis';
import { z } from 'zod';

const limit = (fallback: number, min = 1) =>
  z.coerce.number().int().min(min).max(2147483647).default(fallback);
const settings = z
  .object({
    PROVIDER_ALERT_WINDOW_MINUTES: limit(60),
    PROVIDER_ALERT_REQUESTS: limit(0, 0),
    PROVIDER_ALERT_TOKENS: limit(0, 0),
    PROVIDER_ALERT_RATE_LIMITS: limit(1),
    HTTP_BODY_BYTES: limit(11 * 1024 * 1024),
    HTTP_RECEIVE_MS: limit(60000),
    HTTP_PROCESS_MS: limit(90000),
    HEALTH_TIMEOUT_MS: limit(2000),
    WORKER_HEARTBEAT_MS: limit(5000),
    WORKER_STALE_MS: limit(20000),
    QUEUE_WAIT_ALERT_MS: limit(120000),
    DOCUMENT_STALE_MS: limit(900000),
    WEBHOOK_OVERDUE_MS: limit(300000)
  })
  .refine(
    (v) => v.WORKER_STALE_MS >= 2 * v.WORKER_HEARTBEAT_MS,
    'Worker expiry must cover at least two heartbeats'
  );
export const loadOperations = (env = process.env) => settings.parse(env);
export type Operations = ReturnType<typeof loadOperations>;
export const requestContext = new AsyncLocalStorage<{
  id: string;
  signal: AbortSignal;
  routeGroup?: string;
}>();
type Event =
  | 'http.request'
  | 'http.failure'
  | 'worker.error'
  | 'worker.heartbeat_error'
  | 'password_reset.error'
  | 'provider.test_error'
  | 'memory.capture_failed'
  | 'queue.error'
  | 'database.error';
export function logEvent(
  level: 'info' | 'warn' | 'error',
  event: Event,
  fields: { status?: number; durationMs?: number; error?: unknown } = {}
) {
  // Allowlist fields and error classifications. Arbitrary messages, stacks and request data may contain secrets.
  const error = fields.error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  const diagnostic =
    typeof code === 'string' &&
    (/^[0-9A-Z]{5}$/.test(code) || ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(code))
      ? code
      : undefined;
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    event,
    requestId: requestContext.getStore()?.id,
    routeGroup: requestContext.getStore()?.routeGroup,
    status: fields.status,
    durationMs: fields.durationMs,
    diagnostic
  });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}

export function readiness(
  db: Pick<Database, 'query'>,
  ping: () => Promise<string>,
  timeout: number
) {
  let running: Promise<boolean> | undefined;
  return async () => {
    // Keep one probe outstanding even if a caller's deadline passes.
    running ??= Promise.allSettled([
      Promise.resolve().then(() => db.query('SELECT 1')),
      Promise.resolve().then(ping)
    ])
      .then(
        ([pg, redis]) =>
          pg.status === 'fulfilled' && redis.status === 'fulfilled' && redis.value === 'PONG'
      )
      .finally(() => {
        running = undefined;
      });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        running,
        new Promise<false>((r) => {
          timer = setTimeout(() => r(false), timeout);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}

// Use Redis time so hosts with different clocks agree on live leases.
const clock = "local t=redis.call('TIME'); local now=t[1]*1000+math.floor(t[2]/1000); ";
export async function workerCount(redis: Redis, key: string) {
  return Number(
    await redis.eval(
      clock +
        "redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now); return redis.call('ZCARD',KEYS[1])",
      1,
      key
    )
  );
}
export function heartbeat(
  redis: Redis,
  key: string,
  healthy: () => boolean,
  interval: number,
  ttl: number
) {
  const id = randomUUID();
  let stopped = false,
    pending = false;
  async function tick() {
    if (stopped || pending || redis.status !== 'ready') return;
    pending = true;
    try {
      if (healthy())
        await redis.eval(
          clock + "redis.call('ZADD',KEYS[1],now+tonumber(ARGV[2]),ARGV[1]); return 1",
          1,
          key,
          id,
          ttl
        );
      else await redis.zrem(key, id);
    } catch (error) {
      logEvent('warn', 'worker.heartbeat_error', { error });
    } finally {
      pending = false;
    }
  }
  const timer = setInterval(() => void tick(), interval);
  timer.unref();
  void tick();
  return async () => {
    stopped = true;
    clearInterval(timer);
    if (redis.status === 'ready') await redis.zrem(key, id);
  };
}
export async function documentMetrics(db: Database, scope: TenantScope, ageMs: number) {
  return db.withTenantScope(
    scope,
    async (c) =>
      (
        await c.query(
          "SELECT count(*) FILTER(WHERE status IN ('extracting','chunking','embedding','deleting') AND updated_at < now()-$1::bigint * interval '1 millisecond')::int AS stuck, count(*) FILTER(WHERE status='failed')::int AS failed, count(*) FILTER(WHERE status='queued' AND updated_at < now()-$1::bigint * interval '1 millisecond')::int AS overdue_queued FROM documents WHERE tenant_id=app_tenant_id() AND deleted_at IS NULL",
          [ageMs]
        )
      ).rows[0]
  );
}

export async function providerUsage(db: Database, scope: TenantScope, ops: Operations) {
  const { rows } = await db.withTenantScope(scope, (c) =>
    c.query(
      `SELECT kind,provider,count(*)::int AS requests,sum(input_tokens::bigint+output_tokens)::text AS tokens,
   count(*) FILTER(WHERE failure_code='PROVIDER_RATE_LIMITED')::int AS rate_limits
   FROM usage_records WHERE tenant_id=app_tenant_id() AND created_at>=now()-$1::int * interval '1 minute' GROUP BY kind,provider ORDER BY kind,provider`,
      [ops.PROVIDER_ALERT_WINDOW_MINUTES]
    )
  );
  return {
    windowMinutes: ops.PROVIDER_ALERT_WINDOW_MINUTES,
    groups: rows.map((r) => ({
      ...r,
      requestAlert: ops.PROVIDER_ALERT_REQUESTS > 0 && r.requests >= ops.PROVIDER_ALERT_REQUESTS,
      tokenAlert:
        ops.PROVIDER_ALERT_TOKENS > 0 && BigInt(r.tokens) >= BigInt(ops.PROVIDER_ALERT_TOKENS),
      rateLimitAlert: r.rate_limits >= ops.PROVIDER_ALERT_RATE_LIMITS
    }))
  };
}

export async function webhookMetrics(db: Database, scope: TenantScope, lagMs: number) {
  return db.withTenantScope(scope, async (c) => {
    const row = (
      await c.query(
        `SELECT
 count(*) FILTER (WHERE d.state='dead')::int AS dead,
 count(*) FILTER (WHERE d.state IN ('sending','pending') AND s.enabled AND d.next_at<=now()-$1::int*interval '1 millisecond')::int AS overdue,
 count(*) FILTER (WHERE d.state IN ('sending','pending') AND NOT s.enabled)::int AS paused
 FROM webhook_deliveries d JOIN webhook_subscriptions s ON s.tenant_id=d.tenant_id AND s.id=d.subscription_id
 WHERE d.tenant_id=app_tenant_id() AND d.state IN ('dead','sending','pending')`,
        [lagMs]
      )
    ).rows[0]!;
    return { ...row, alert: row.dead > 0 || row.overdue > 0, thresholdMs: lagMs };
  });
}
