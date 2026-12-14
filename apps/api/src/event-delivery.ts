import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { request } from 'node:https';
import { decryptCredential, encryptCredential } from '@rag/security';
import type { Database, ScopedClient } from '@rag/database';
import { queueQuotaEvents } from './customer-health.js';
import { z } from 'zod';
import { routableIPv4, websiteUrl } from './demo-website.js';
const eventType = z.enum([
  'support.opened',
  'support.replied',
  'support.in_progress',
  'support.waiting_for_customer',
  'support.escalated',
  'support.resolved',
  'support.closed',
  'support.triaged',
  'support.feedback',
  'demo.created',
  'demo.renew',
  'demo.revoke',
  'demo.purge',
  'demo.converted',
  'demo.accepted',
  'workflow.saved',
  'workflow.submitted',
  'workflow.approve',
  'workflow.cancel',
  'workflow.archived',
  'workflow.active',
  'workflow.paused',
  'workflow.restore',
  'invoice.created',
  'invoice.zero_balance_settled',
  'invoice.credited',
  'payment.recorded',
  'payment.unconfirmed',
  'subscription.assigned',
  'subscription.settled',
  'subscription.renewed',
  'subscription.cancel-now',
  'subscription.cancel-at-end',
  'subscription.suspend',
  'subscription.resume',
  'subscription.enable-renewal-invoicing',
  'subscription.disable-renewal-invoicing',
  'customer.profile_updated',
  'support_agent.revoked',
  'lead.follow_up_due',
  'document.indexed',
  'document.failed',
  'run.awaiting_approval',
  'run.completed',
  'run.failed',
  'usage.rate_limited',
  'usage.unconfirmed',
  'quota.chatbots_reached',
  'quota.documents_reached',
  'quota.storage_reached',
  'quota.requests_reached',
  'quota.tokens_reached',
  'run.signal'
]);
const uuid = z.uuid();
const json = (v: unknown, status = 200) =>
  Response.json(v, { status, headers: { 'cache-control': 'no-store' } });
export async function eventSettings(c: ScopedClient, action: string, input: unknown) {
  if (action === 'list')
    return json({
      events: eventType.options,
      subscriptions: (
        await c.query(
          'SELECT id,endpoint,event_type,key_version,enabled FROM webhook_subscriptions WHERE tenant_id=app_tenant_id() ORDER BY endpoint'
        )
      ).rows,
      deliveries: (
        await c.query(
          'SELECT id,subscription_id,event_id,state,attempts,last_status,created_at FROM webhook_deliveries WHERE tenant_id=app_tenant_id() ORDER BY created_at DESC LIMIT 100'
        )
      ).rows
    });
  let target: string, secret: string | undefined;
  if (action === 'subscribe') {
    const v = z.strictObject({ endpoint: z.string().max(1024), event: eventType }).safeParse(input);
    if (!v.success) return json({ error: 'INVALID_INPUT' }, 400);
    let u;
    try {
      u = websiteUrl(v.data.endpoint);
    } catch {
      return json({ error: 'INVALID_ENDPOINT' }, 400);
    }
    await c.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('hooks:'||app_tenant_id()::text,0))"
    );
    secret = randomBytes(32).toString('base64url');
    const row = (
      await c.query(
        'INSERT INTO webhook_subscriptions(tenant_id,owner_id,endpoint,event_type,encrypted_key) SELECT app_tenant_id(),app_user_id(),$1,$2,$3 WHERE (SELECT count(*) FROM webhook_subscriptions WHERE tenant_id=app_tenant_id())<16 ON CONFLICT DO NOTHING RETURNING id',
        [u.href, v.data.event, encryptCredential(secret)]
      )
    ).rows[0];
    if (!row) return json({ error: 'SUBSCRIPTION_CONFLICT' }, 409);
    target = row.id;
  } else {
    const v = z.strictObject({ id: uuid }).safeParse(input);
    if (!v.success) return json({ error: 'INVALID_INPUT' }, 400);
    target = v.data.id;
    let found;
    if (action === 'rotate') {
      secret = randomBytes(32).toString('base64url');
      found = await c.query(
        'UPDATE webhook_subscriptions SET key_version=key_version+1,encrypted_key=$2 WHERE tenant_id=app_tenant_id() AND id=$1 RETURNING id',
        [target, encryptCredential(secret)]
      );
    } else if (action === 'enable' || action === 'disable')
      found = await c.query(
        'UPDATE webhook_subscriptions SET enabled=$2 WHERE id=$1 AND tenant_id=app_tenant_id() RETURNING id',
        [target, action === 'enable']
      );
    else if (action === 'replay')
      found = await c.query(
        "UPDATE webhook_deliveries SET state='pending',attempts=0,next_at=now(),lease=NULL WHERE id=$1 AND tenant_id=app_tenant_id() AND state='dead' RETURNING id",
        [target]
      );
    else return json({ error: 'INVALID_ACTION' }, 400);
    if (!found.rows.length) return json({ error: 'UNAVAILABLE' }, 404);
  }
  await c.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),$1,'webhook',$2)",
    ['webhook.' + action, target]
  );
  return json({ id: target, ...(secret ? { signingKey: secret } : {}) });
}
export function signEvent(
  key: string,
  subscription: string,
  id: string,
  version: string,
  stamp: string,
  raw: string
) {
  return createHmac('sha256', key)
    .update([subscription, id, version, stamp, raw].join('.'))
    .digest('hex');
}
export async function consumeEvent(
  c: ScopedClient,
  subscription: string,
  key: string,
  version: number,
  h: Headers,
  raw: string,
  apply: (event: unknown) => Promise<void>,
  now = Date.now()
) {
  const id = h.get('x-rag-delivery') ?? '',
    ts = h.get('x-rag-time') ?? '',
    sig = h.get('x-rag-signature') ?? '';
  if (
    Buffer.byteLength(raw) > 8192 ||
    !uuid.safeParse(id).success ||
    h.get('x-rag-subscription') !== subscription ||
    (h.has('x-rag-schema') && h.get('x-rag-schema') !== '1') ||
    h.get('x-rag-version') !== String(version) ||
    !/^\d{10}$/.test(ts) ||
    Math.abs(Math.floor(now / 1000) - Number(ts)) > 300 ||
    !/^[a-f0-9]{64}$/.test(sig) ||
    !timingSafeEqual(
      Buffer.from(sig, 'hex'),
      Buffer.from(signEvent(key, subscription, id, String(version), ts, raw), 'hex')
    )
  )
    throw new Error('INVALID_EVENT_SIGNATURE');
  const event = z
    .strictObject({
      eventId: uuid,
      tenantId: uuid,
      action: eventType,
      targetId: uuid.nullable(),
      occurredAt: z.string().datetime({ offset: true })
    })
    .parse(JSON.parse(raw));
  const digest = createHash('sha256').update(raw).digest('hex');
  const inserted = await c.query(
    'INSERT INTO webhook_receipts(tenant_id,subscription_id,delivery_id,digest) SELECT app_tenant_id(),$1,$2,$3 WHERE app_tenant_id()=$4::uuid ON CONFLICT DO NOTHING RETURNING delivery_id',
    [subscription, id, digest, event.tenantId]
  );
  if (!inserted.rows.length) {
    const prior = await c.query(
      'SELECT digest FROM webhook_receipts WHERE tenant_id=app_tenant_id() AND tenant_id=$3 AND subscription_id=$1 AND delivery_id=$2',
      [subscription, id, event.tenantId]
    );
    if (prior.rows[0]?.digest !== digest) throw new Error('EVENT_CONFLICT');
    return 'duplicate';
  }
  await apply(event);
  return 'applied';
}
async function post(endpoint: string, raw: string, headers: Record<string, string>) {
  const u = websiteUrl(endpoint),
    resolver = new Resolver({ timeout: 1500, tries: 1 });
  const ips = await resolver.resolve4(u.hostname);
  if (!ips.length || ips.some((ip) => !routableIPv4(ip))) throw new Error('ENDPOINT_UNAVAILABLE');
  return new Promise<number>((resolve, reject) => {
    const req = request(
      {
        hostname: ips[0]!,
        servername: u.hostname,
        path: u.pathname,
        port: 443,
        method: 'POST',
        agent: false,
        rejectUnauthorized: true,
        signal: AbortSignal.timeout(5000),
        headers: {
          ...headers,
          host: u.hostname,
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(raw))
        }
      },
      (res) => {
        resolve(res.statusCode ?? 0);
        res.destroy();
      }
    );
    req.on('error', reject);
    req.end(raw);
  });
}
export async function deliverOne(db: Database, tenant: string, send = post) {
  const scope = <T>(fn: (c: ScopedClient) => Promise<T>) =>
    db.withTransaction(async (c) => {
      await c.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
      return fn(c);
    });
  const row = await scope(async (c) => {
    // A concurrent sampler may commit deliveries while this transaction
    // waits on the period index. Claim against the pick statement's clock.
    await queueQuotaEvents(c);
    await c.query(
      "UPDATE webhook_deliveries SET state='dead',lease=NULL WHERE tenant_id=app_tenant_id() AND state='sending' AND attempts>=5 AND next_at<=now()"
    );
    return (
      await c.query(`WITH pick AS (
 SELECT d.id,s.endpoint,s.key_version,s.encrypted_key FROM webhook_deliveries d
 JOIN webhook_subscriptions s ON s.tenant_id=d.tenant_id AND s.id=d.subscription_id
 JOIN tenant_memberships m ON m.tenant_id=s.tenant_id AND m.user_id=s.owner_id AND m.status='active' AND m.role='client_owner'
 JOIN users u ON u.id=m.user_id AND u.status='active' JOIN tenants t ON t.id=s.tenant_id AND t.status IN('active','trial')
 WHERE d.tenant_id=app_tenant_id() AND s.enabled AND d.state IN('pending','sending') AND d.next_at<=statement_timestamp() AND d.attempts<5 ORDER BY d.next_at,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED)
 UPDATE webhook_deliveries d SET state='sending',lease=gen_random_uuid(),attempts=attempts+1,next_at=now()+interval '1 minute' FROM pick p WHERE d.id=p.id AND d.tenant_id=app_tenant_id() RETURNING d.*,p.endpoint,p.key_version,p.encrypted_key`)
    ).rows[0];
  });
  if (!row) return;
  if (row.payload.action === 'lead.follow_up_due') {
    const valid = await scope(async (c) => {
      const live = await c.query(
        `SELECT 1 FROM leads WHERE tenant_id=app_tenant_id() AND id=$1 AND follow_up_event=$2 AND status<>'closed'
       AND follow_up <= (now() AT TIME ZONE 'UTC')::date FOR SHARE`,
        [row.payload.targetId, row.event_id]
      );
      if (live.rows.length) return true;
      await c.query(
        "UPDATE webhook_deliveries SET state='cancelled',lease=NULL WHERE tenant_id=app_tenant_id() AND id=$1 AND lease=$2",
        [row.id, row.lease]
      );
      return false;
    });
    if (!valid) return;
  }
  const raw = JSON.stringify(row.payload),
    ts = String(Math.floor(Date.now() / 1000)),
    version = String(row.key_version);
  let status = 0;
  try {
    status = await send(row.endpoint, raw, {
      'x-rag-time': ts,
      'x-rag-delivery': row.id,
      'x-rag-subscription': row.subscription_id,
      'x-rag-version': version,
      'x-rag-schema': '1',
      'x-rag-signature': signEvent(
        decryptCredential(row.encrypted_key),
        row.subscription_id,
        row.id,
        version,
        ts,
        raw
      )
    });
  } catch {
    status = 0;
  }
  const delivered = status >= 200 && status < 300;
  await scope((c) =>
    c.query(
      "UPDATE webhook_deliveries SET state=$3,last_status=$4,lease=NULL,delivered_at=CASE WHEN $3='delivered' THEN now() END,next_at=now()+$5::int*interval '1 second' WHERE tenant_id=app_tenant_id() AND id=$1 AND lease=$2",
      [
        row.id,
        row.lease,
        delivered ? 'delivered' : row.attempts >= 5 ? 'dead' : 'pending',
        status || null,
        15 * 2 ** row.attempts
      ]
    )
  );
}
