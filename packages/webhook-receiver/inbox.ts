import type { DatabaseSync } from 'node:sqlite';
import { acceptDelivery, type WorkspaceEvent } from './verify-delivery.js';

// Use a separate local database owned by the receiver. Store only verified event metadata.
export function createInbox(db: DatabaseSync, expected: Parameters<typeof acceptDelivery>[0]) {
  db.exec(`CREATE TABLE IF NOT EXISTS rag_inbox (
 tenant TEXT NOT NULL,subscription TEXT NOT NULL,delivery TEXT NOT NULL,event_id TEXT NOT NULL,
 digest TEXT NOT NULL,body TEXT NOT NULL,received INTEGER NOT NULL,processed INTEGER,
 PRIMARY KEY(tenant,subscription,delivery),UNIQUE(tenant,subscription,event_id))`);
  const scope = [expected.tenantId, expected.subscription] as const;
  const write = db.prepare(
    'INSERT INTO rag_inbox(tenant,subscription,delivery,event_id,digest,body,received) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING'
  );
  const prior = db.prepare(
    'SELECT digest,delivery FROM rag_inbox WHERE tenant=? AND subscription=? AND event_id=?'
  );
  const read = db.prepare(
    'SELECT delivery,body FROM rag_inbox WHERE tenant=? AND subscription=? AND processed IS NULL ORDER BY received,delivery LIMIT 1'
  );
  const done = db.prepare(
    'UPDATE rag_inbox SET processed=? WHERE tenant=? AND subscription=? AND delivery=? AND processed IS NULL'
  );
  const binding = { ...expected };
  if (db.isTransaction) throw new Error('INBOX_REQUIRES_AUTOCOMMIT');
  return {
    async receive(headers: Headers, body: string) {
      if (db.isTransaction) throw new Error('INBOX_REQUIRES_AUTOCOMMIT');
      return acceptDelivery(binding, headers, body, async ({ deliveryId, digest, event }) => {
        if (
          write.run(...scope, deliveryId, event.eventId, digest, JSON.stringify(event), Date.now())
            .changes === 1
        )
          return 'applied';
        const row = prior.get(...scope, event.eventId);
        return row?.digest === digest && row.delivery === deliveryId ? 'duplicate' : 'conflict';
      });
    },
    next() {
      const row = read.get(...scope);
      return row
        ? {
            deliveryId: String(row.delivery),
            event: JSON.parse(String(row.body)) as WorkspaceEvent
          }
        : null;
    },
    acknowledge(deliveryId: string) {
      return done.run(Date.now(), ...scope, deliveryId).changes === 1;
    }
  };
}
