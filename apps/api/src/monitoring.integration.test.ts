import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase } from '@rag/database';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { describe, it, expect, vi } from 'vitest';
import { apiServer } from './http-server.js';
import {
  loadOperations,
  readiness,
  documentMetrics,
  heartbeat,
  workerCount
} from './operations.js';
import { BullDocumentQueue, startDocumentWorker } from './document-queue.js';
import { handleApiRequest } from './routes.js';
import { AuthenticationService } from './auth.js';
import { MembershipService, DevelopmentMailAdapter } from './memberships.js';
import { PostgresRateLimiter } from './security.js';

const config = loadOperations({});
async function listen(
  dispatch: Parameters<typeof apiServer>[2],
  ready = async () => true,
  settings = config
) {
  const server = apiServer('http://localhost', settings, dispatch, ready);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    close: async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  };
}
describe('production operations', () => {
  it('serves bounded probes and preserves liveness with either dependency offline', async () => {
    const db = createDatabase(process.env.DATABASE_URL!);
    const redis = new Redis(process.env.QUEUE_URL!);
    const ready = readiness(db, () => redis.ping(), 500);
    const app = await listen(async () => new Response(), ready);
    let redisClosed = false,
      pgClosed = false;
    try {
      expect((await fetch(app.url + '/health/live')).status).toBe(200);
      await Promise.all([db.query('SELECT 1'), redis.ping()]);
      expect((await fetch(app.url + '/health/ready')).status).toBe(200);
      await redis.quit();
      redisClosed = true;
      const unavailable = await fetch(app.url + '/health/ready');
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toEqual({ status: 'unavailable' });
      const other = new Redis(process.env.QUEUE_URL!);
      try {
        await db.close();
        pgClosed = true;
        expect(await readiness(db, () => other.ping(), 500)()).toBe(false);
      } finally {
        await other.quit();
      }
      expect((await fetch(app.url + '/health/live')).status).toBe(200);
      let calls = 0;
      const slow = readiness(
        {
          query: () => {
            calls++;
            return new Promise(() => {});
          }
        },
        async () => 'PONG',
        15
      );
      expect(await Promise.all([slow(), slow()])).toEqual([false, false]);
      expect(calls).toBe(1);
    } finally {
      await app.close();
      if (!redisClosed) redis.disconnect();
      if (!pgClosed) await db.close();
    }
  }, 20000);
  it('rejects oversized bodies (including chunked), malformed JSON and incomplete requests before side effects', async () => {
    const db = createDatabase(process.env.DATABASE_URL!);
    const services = {
      database: db,
      auth: new AuthenticationService(db),
      memberships: new MembershipService(db),
      mail: new DevelopmentMailAdapter(),
      limiter: new PostgresRateLimiter(db)
    };
    let dispatches = 0;
    const app = await listen(
      async (r) => {
        dispatches++;
        return handleApiRequest(r, services);
      },
      undefined,
      { ...config, HTTP_BODY_BYTES: 32, HTTP_RECEIVE_MS: 250 }
    );
    try {
      expect((await fetch(app.url, { method: 'POST', body: 'a'.repeat(33) })).status).toBe(413);
      const send = (end: boolean, value: string) =>
        new Promise<number>((resolve, reject) => {
          const req = request(app.url, { method: 'POST' }, (r) => {
            r.resume();
            resolve(r.statusCode!);
          });
          req.on('error', reject);
          req.write(value);
          if (end) req.end();
        });
      expect(await send(true, 'b'.repeat(33))).toBe(413);
      expect(await send(false, '{')).toBe(408);
      const interrupted = request(app.url, { method: 'POST' });
      interrupted.on('error', () => {});
      interrupted.write('{');
      await delay(20);
      interrupted.destroy();
      await delay(20);
      expect(dispatches).toBe(0);
      expect((await fetch(app.url + '/v1/auth/login', { method: 'POST', body: '{' })).status).toBe(
        400
      );
      expect((await fetch(app.url + '/v1/admin/operations?tenant=' + randomUUID())).status).toBe(
        403
      );
    } finally {
      await app.close();
      await db.close();
    }
  });
  it('streams responses, preserves multipart data and cookies, and cancels timed-out or disconnected requests', async () => {
    let observed = 0;
    const app = await listen(
      async (r) => {
        if (r.method === 'POST') {
          const data = await r.formData();
          const file = data.get('file') as File;
          return new Response(await file.text(), {
            headers: [
              ['set-cookie', 'a=1'],
              ['set-cookie', 'b=2']
            ]
          });
        }
        if (r.url.endsWith('/slow')) {
          await once(r.signal, 'abort');
          observed++;
          return new Response();
        }
        let timer: NodeJS.Timeout;
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array([1]));
              timer = setTimeout(() => {
                c.enqueue(new Uint8Array([2]));
                c.close();
              }, 100);
            },
            cancel() {
              clearTimeout(timer);
            }
          })
        );
      },
      undefined,
      { ...config, HTTP_PROCESS_MS: 350 }
    );
    try {
      const form = new FormData();
      form.append('file', new Blob(['original document']), 'test.txt');
      const upload = await fetch(app.url, { method: 'POST', body: form });
      expect(await upload.text()).toBe('original document');
      expect(upload.headers.getSetCookie()).toHaveLength(2);
      const stream = (await fetch(app.url)).body!.getReader();
      expect((await stream.read()).value).toEqual(Uint8Array.of(1));
      expect((await stream.read()).value).toEqual(Uint8Array.of(2));
      expect((await fetch(app.url + '/slow')).status).toBe(504);
      const cancel = new AbortController();
      const result = fetch(app.url + '/slow', { signal: cancel.signal }).catch(() => {});
      await delay(100);
      cancel.abort();
      await result;
      await vi.waitFor(() => expect(observed).toBe(2));
    } finally {
      await app.close();
    }
  });
  it('correlates safe failures without logging attacker-controlled fields or exception messages', async () => {
    const logs = [
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {})
    ];
    const secret = 'test-sensitive-marker';
    const app = await listen(async () => {
      throw Object.assign(new Error('smtp://user:' + secret + '@private.invalid'), {
        code: 'ECONNREFUSED',
        password: secret
      });
    });
    try {
      const res = await fetch(app.url + '/reset?token=' + secret, {
        method: 'POST',
        headers: {
          authorization: secret,
          cookie: secret,
          'x-api-key': secret,
          'x-request-id': secret
        },
        body: JSON.stringify({ password: secret, CREDENTIAL_ENCRYPTION_KEY: secret })
      });
      expect(res.status).toBe(500);
      const id = res.headers.get('x-request-id');
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(await res.json()).toEqual({ error: 'INTERNAL_ERROR', requestId: id });
      const lines = JSON.stringify(logs.map((l) => l.mock.calls));
      expect(lines).toContain(id);
      expect(lines).toContain('ECONNREFUSED');
      expect(lines).not.toContain(secret);
      expect(lines).not.toContain('private.invalid');
    } finally {
      await app.close();
      logs.forEach((l) => l.mockRestore());
    }
  });
  it('reports queue backlog, final failures, refreshing worker leases, shutdown during work and expired crash leases', async () => {
    const prefix = 'monitor-' + randomUUID(),
      url = process.env.QUEUE_URL!,
      redis = new Redis(url);
    const queue = new Queue('document-processing', { prefix, connection: redis });
    const probe = new BullDocumentQueue(url, prefix);
    const key = queue.toKey('worker-heartbeats');
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let active = false;
    await queue.add(
      'failure',
      { documentId: 'failure' },
      { timestamp: Date.now() - 5000, removeOnFail: true }
    );
    let worker: ReturnType<typeof startDocumentWorker> | undefined;
    try {
      await vi.waitFor(async () =>
        expect(await probe.metrics(1000)).toMatchObject({
          workers: 0,
          waiting: 1,
          waitingOverThreshold: true
        })
      );
      worker = startDocumentWorker(
        url,
        {
          async process(_t, _u, id) {
            if (id === 'failure') throw new Error('fixture');
            active = true;
            await gate;
            return { documentId: id, status: 'indexed', chunks: 1 };
          }
        },
        { prefix },
        { ...config, WORKER_HEARTBEAT_MS: 40, WORKER_STALE_MS: 400 }
      );
      await vi.waitFor(async () =>
        expect(await probe.metrics(1000)).toMatchObject({
          workers: 1,
          waiting: 0,
          failedJobsTotal: 1
        })
      );
      await delay(500);
      expect(await workerCount(redis, key)).toBe(1);
      await queue.add('hold', { documentId: 'hold' });
      await vi.waitFor(() => expect(active).toBe(true));
      const closed = worker.close();
      await vi.waitFor(async () => expect(await workerCount(redis, key)).toBe(0));
      release();
      await closed;
      const crashed = new Redis(url);
      await once(crashed, 'ready');
      const stop = heartbeat(crashed, key, () => true, 30, 200);
      try {
        await vi.waitFor(async () => expect(await workerCount(redis, key)).toBe(1));
        crashed.disconnect();
        await vi.waitFor(async () => expect(await workerCount(redis, key)).toBe(0));
      } finally {
        crashed.disconnect();
        await stop();
      }
    } finally {
      release();
      await worker?.close();
      await queue.obliterate({ force: true });
      await queue.close();
      await probe.close();
      await redis.quit();
    }
  });
  it('counts stale, queued and failed documents within one tenant without changing their states', async () => {
    const db = createDatabase(process.env.DATABASE_URL!),
      tenantId = randomUUID(),
      userId = randomUUID(),
      other = randomUUID();
    const scope = { tenantId, userId };
    try {
      await db.query("INSERT INTO tenants(id,name,slug) VALUES($1::uuid,'Monitoring fixture',$2)", [
        tenantId,
        'drill-' + tenantId
      ]);
      await db.withTenantScope(scope, async (c) => {
        const bot = await c.query(
          "INSERT INTO chatbots(tenant_id,name) VALUES(app_tenant_id(),'fixture') RETURNING id"
        );
        const source = await c.query(
          "INSERT INTO knowledge_sources(tenant_id,chatbot_id,name) VALUES(app_tenant_id(),$1,'fixture') RETURNING id",
          [bot.rows[0]!.id]
        );
        for (const [status, old] of [
          ['extracting', true],
          ['chunking', true],
          ['embedding', false],
          ['failed', true],
          ['queued', true]
        ]) {
          await c.query(
            "INSERT INTO documents(tenant_id,knowledge_source_id,filename,storage_key,mime_type,byte_size,status,updated_at) VALUES(app_tenant_id(),$1,'fixture.txt',$2,'text/plain',5,$3,now()-$4::int*interval '1 hour')",
            [source.rows[0]!.id, randomUUID(), status, old ? 1 : 0]
          );
        }
      });
      expect(await documentMetrics(db, scope, 300000)).toEqual({
        stuck: 2,
        failed: 1,
        overdue_queued: 1
      });
      expect(await documentMetrics(db, { tenantId: other, userId }, 300000)).toEqual({
        stuck: 0,
        failed: 0,
        overdue_queued: 0
      });
    } finally {
      await db.withTenantScope(scope, async (c) => {
        for (const table of ['documents', 'knowledge_sources', 'chatbots'])
          await c.query('DELETE FROM ' + table + ' WHERE tenant_id=$1', [tenantId]);
      });
      await db.query('DELETE FROM tenants WHERE id=$1', [tenantId]);
      await db.close();
    }
  });
});
