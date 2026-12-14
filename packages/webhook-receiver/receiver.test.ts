import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createInbox } from './inbox.js';
import { verifyDelivery, eventType } from './verify-delivery.js';
import { signEvent } from '../../apps/api/src/event-delivery.js';

function fixture() {
  const key = randomBytes(32).toString('base64url'),
    subscription = randomUUID(),
    tenantId = randomUUID(),
    id = randomUUID();
  const expected = { subscription, tenantId, action: 'run.signal' as const, key, version: 2 };
  const event = {
    tenantId,
    eventId: randomUUID(),
    targetId: randomUUID(),
    action: expected.action,
    occurredAt: new Date().toISOString()
  };
  const raw = JSON.stringify(event);
  const now = Date.now();
  const sign = (body = raw, stamp = String(Math.floor(now / 1000))) =>
    new Headers({
      'x-rag-schema': '1',
      'x-rag-time': stamp,
      'x-rag-version': '2',
      'x-rag-delivery': id,
      'x-rag-subscription': subscription,
      'x-rag-signature': signEvent(key, subscription, id, '2', stamp, body)
    });
  return { expected, event, sign, raw, now, id };
}

describe('independent webhook inbox', () => {
  it('accepts the full catalogue and rejects crossed tenant, action, subscription, version, key, time and modified body', () => {
    const { expected, event, sign, raw, now } = fixture();
    for (const action of eventType.options) {
      const body = JSON.stringify({ ...event, action });
      expect(verifyDelivery({ ...expected, action }, sign(body), body).event.action).toBe(action);
    }
    for (const changes of [
      { tenantId: randomUUID() },
      { action: 'support.opened' as const },
      { subscription: randomUUID() },
      { key: randomBytes(32).toString('base64url') },
      { version: 3 }
    ]) {
      expect(() => verifyDelivery({ ...expected, ...changes }, sign(), raw)).toThrow();
    }
    for (const delta of [-301000, 301000])
      expect(() => verifyDelivery(expected, sign(), raw, now + delta)).toThrow(
        'INVALID_EVENT_SIGNATURE'
      );
    expect(() => verifyDelivery(expected, sign(), raw + ' ')).toThrow('INVALID_EVENT_SIGNATURE');
    for (const body of ['{', JSON.stringify({ ...event, private: 'excluded' })])
      expect(() => verifyDelivery(expected, sign(body), body)).toThrow('INVALID_EVENT_BODY');
  });
  it('acknowledges retried HTTP deliveries only after durable acceptance and rejects conflicting replays', async () => {
    const { expected, event, sign, raw, id } = fixture();
    const dir = mkdtempSync(join(tmpdir(), 'rag-inbox-'));
    const file = join(dir, 'receiver.sqlite');
    let db = new DatabaseSync(file);
    let inbox = createInbox(db, expected);
    const server = createServer(async (req, res) => {
      try {
        const parts: Buffer[] = [];
        for await (const p of req) parts.push(p);
        const result = await inbox.receive(
          new Headers(req.headers as Record<string, string>),
          Buffer.concat(parts).toString()
        );
        res.writeHead(result === 'duplicate' ? 200 : 202).end();
      } catch {
        res.writeHead(400).end();
      }
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw Error('No local address');
      const send = async (body = raw, headers = sign(body)) =>
        (await fetch('http://127.0.0.1:' + addr.port, { method: 'POST', headers, body })).status;
      expect(await send(raw, new Headers())).toBe(400);
      db.exec('BEGIN');
      try {
        await expect(inbox.receive(sign(), raw)).rejects.toThrow('INBOX_REQUIRES_AUTOCOMMIT');
      } finally {
        db.exec('ROLLBACK');
      }
      const unbound = createInbox(db, { ...expected, action: undefined as never });
      await expect(unbound.receive(sign(), raw)).rejects.toThrow('INVALID_EVENT_BINDING');

      expect(inbox.next()).toBeNull();
      expect((await Promise.all([send(), send()])).sort()).toEqual([200, 202]);
      expect(await send(JSON.stringify({ ...event, targetId: randomUUID() }))).toBe(400);
      db.close();
      db = new DatabaseSync(file);
      inbox = createInbox(db, expected);
      const reopened = inbox;
      const other = createInbox(db, { ...expected, tenantId: randomUUID() });
      expect(other.next()).toBeNull();
      expect(other.acknowledge(id)).toBe(false);
      expect(reopened.next()).toEqual({ event, deliveryId: id });
      expect(reopened.acknowledge(id)).toBe(true);
      expect(await send()).toBe(200);
      expect(inbox.next()).toBeNull();
    } finally {
      server.close();
      server.closeAllConnections();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
