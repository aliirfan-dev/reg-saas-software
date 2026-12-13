import { createHash } from 'node:crypto';
import type { ScopedClient } from '@rag/database';

export type Money = { currency: string; minorUnits: number };
export type ProviderOperation = { externalId: string; state: 'pending' | 'confirmed' | 'declined' };
export interface PaymentProvider {
  authorize(input: {
    money: Money;
    customerRef: string;
    idempotencyKey: string;
  }): Promise<ProviderOperation>;
  confirm(externalId: string, idempotencyKey: string): Promise<ProviderOperation>;
  refund(externalId: string, money: Money, idempotencyKey: string): Promise<ProviderOperation>;
  reconcile(externalId: string): Promise<ProviderOperation>;
  verifyWebhook(
    raw: Uint8Array,
    headers: Headers
  ): Promise<{ eventId: string; externalId: string; state: ProviderOperation['state'] }>;
}

// Caller supplies a tenant transaction and its configured adapter. A future integration
// must resolve the external object to this tenant before applying a verified event.
export async function consumeVerifiedEvent(
  c: ScopedClient,
  provider: string,
  adapter: Pick<PaymentProvider, 'verifyWebhook'>,
  raw: Uint8Array,
  headers: Headers,
  apply: (event: Awaited<ReturnType<PaymentProvider['verifyWebhook']>>) => Promise<void>
) {
  const event = await adapter.verifyWebhook(raw, headers);
  return recordVerifiedEvent(c, provider, event, raw, apply);
}

export async function recordVerifiedEvent<T extends { eventId: string; externalId: string }>(
  c: ScopedClient,
  provider: string,
  event: T,
  raw: Uint8Array,
  apply: (event: T) => Promise<void>
) {
  if (!event.eventId || !event.externalId) throw new Error('Invalid verified payment event');
  const digest = createHash('sha256').update(raw).digest('hex');
  const inserted = await c.query(
    'INSERT INTO billing_events(tenant_id,provider,event_id,digest) VALUES(app_tenant_id(),$1,$2,$3) ON CONFLICT DO NOTHING RETURNING event_id',
    [provider, event.eventId, digest]
  );
  if (!inserted.rows.length) {
    const prior = await c.query(
      'SELECT digest FROM billing_events WHERE tenant_id=app_tenant_id() AND provider=$1 AND event_id=$2',
      [provider, event.eventId]
    );
    if (prior.rows[0]?.digest !== digest) throw new Error('Payment event content conflict');
    return 'duplicate';
  }
  await apply(event);
  return 'applied';
}
