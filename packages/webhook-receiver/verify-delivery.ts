import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const eventType = z.enum([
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
const envelope = z.strictObject({
  eventId: uuid,
  tenantId: uuid,
  action: eventType,
  targetId: uuid.nullable(),
  occurredAt: z.string().datetime({ offset: true })
});
export type WorkspaceEvent = z.infer<typeof envelope>;
export function verifyDelivery(
  expected: {
    subscription: string;
    key: string;
    version: number;
    tenantId: string;
    action?: WorkspaceEvent['action'];
  },
  h: Headers,
  raw: string,
  now = Date.now()
) {
  const { subscription, key, version, tenantId } = expected;
  const id = h.get('x-rag-delivery') ?? '',
    ts = h.get('x-rag-time') ?? '',
    sig = h.get('x-rag-signature') ?? '';
  if (
    !uuid.safeParse(subscription).success ||
    !uuid.safeParse(tenantId).success ||
    !/^[A-Za-z0-9_-]{43}$/.test(key) ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !Number.isFinite(now) ||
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
      createHmac('sha256', key).update([subscription, id, version, ts, raw].join('.')).digest()
    )
  )
    throw new Error('INVALID_EVENT_SIGNATURE');
  let event: WorkspaceEvent;
  try {
    event = envelope.parse(JSON.parse(raw));
  } catch {
    throw new Error('INVALID_EVENT_BODY');
  }
  if (
    event.tenantId !== tenantId ||
    (expected.action !== undefined && expected.action !== event.action)
  )
    throw new Error('EVENT_CONFLICT');
  return {
    event,
    deliveryId: id,
    subscription,
    digest: createHash('sha256').update(raw).digest('hex')
  };
}

// The sink commits the receipt and local work atomically in the receiver's own store.
export async function acceptDelivery(
  expected: Parameters<typeof verifyDelivery>[0] & { action: WorkspaceEvent['action'] },
  h: Headers,
  raw: string,
  store: (
    verified: ReturnType<typeof verifyDelivery>
  ) => Promise<'applied' | 'duplicate' | 'conflict'>
) {
  if (!eventType.safeParse(expected.action).success) throw new Error('INVALID_EVENT_BINDING');
  const verified = verifyDelivery(expected, h, raw);
  const result = await store(verified);
  if (result !== 'applied' && result !== 'duplicate') throw new Error('EVENT_CONFLICT');
  return result;
}
