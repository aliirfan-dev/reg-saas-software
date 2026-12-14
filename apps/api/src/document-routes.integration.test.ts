import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startS3TestServer } from './fixtures/s3-test-server.js';
import { createPrivateStorage } from './storage.js';
import { loadConfig } from './config.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '@rag/database';
import { encryptCredential, hashPassword } from '@rag/security';
import type { PrivateObjectStorage, ProviderResolver, ProviderRuntime } from '@rag/rag';
import { AuthenticationService } from './auth.js';
import type { DocumentQueue } from './document-queue.js';
import { RagService } from './rag-service.js';
import { DocumentWorker } from './document-worker.js';
import { DevelopmentMailAdapter, MembershipService } from './memberships.js';
import { handleApiRequest } from './routes.js';
import { PostgresRateLimiter } from './security.js';

const databaseUrl = process.env.DATABASE_URL;
const live = databaseUrl ? describe : describe.skip;
const tenantA = '71717171-7171-4717-8717-717171717171';
const tenantB = '72727272-7272-4727-8727-727272727272';
const user = '73737373-7373-4737-8737-737373737373';
const bot = '74747474-7474-4747-8747-747474747474';

class Queue implements DocumentQueue {
  readonly jobs: { tenantId: string; userId: string; documentId: string; force?: boolean }[] = [];
  async enqueue(input: { tenantId: string; userId: string; documentId: string; force?: boolean }) {
    this.jobs.push(input);
    return { id: input.documentId };
  }
  async close() {}
}

class Provider implements ProviderRuntime {
  async embed(input: { text: string[] }) {
    return { vectors: input.text.map(() => [0.25, 0.5]), inputTokens: input.text.length };
  }
  async answer() {
    return { text: 'unused', inputTokens: 0, outputTokens: 0 };
  }
}

class Resolver implements ProviderResolver {
  resolve() {
    return new Provider();
  }
}

live('document HTTP upload workflow', () => {
  let db: Database;
  let storage: PrivateObjectStorage;
  let localRoot: string;
  let queue: Queue;
  let handler: (request: Request, store?: PrivateObjectStorage) => Promise<Response>;

  beforeAll(async () => {
    process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 6).toString('base64');
    db = createDatabase(databaseUrl!);
    localRoot = await mkdtemp(join(tmpdir(), 'rag-local-upload-'));
    storage = createPrivateStorage(
      loadConfig({
        APP_BASE_URL: 'http://app.test',
        API_BASE_URL: 'http://api.test',
        DATABASE_URL: databaseUrl!,
        LOCAL_STORAGE_PATH: localRoot
      })
    );
    queue = new Queue();
    await db.query(
      "INSERT INTO tenants (id,name,slug) VALUES ($1,'Upload A','upload-a'),($2,'Upload B','upload-b') ON CONFLICT DO NOTHING",
      [tenantA, tenantB]
    );
    await db.query(
      "INSERT INTO users (id,email,password_hash,status) VALUES ($1,'upload@example.invalid',$2,'active') ON CONFLICT (id) DO UPDATE SET password_hash=EXCLUDED.password_hash,status='active'",
      [user, await hashPassword('Upload password')]
    );
    await db.withTenantScope({ tenantId: tenantA, userId: user }, async (c) => {
      await c.query(
        "INSERT INTO tenant_memberships (tenant_id,user_id,role,status) VALUES (app_tenant_id(),$1,'client_owner','active') ON CONFLICT DO NOTHING",
        [user]
      );
      await c.query(
        "INSERT INTO chatbots (id,tenant_id,name,is_active) VALUES ($1,app_tenant_id(),'Upload Bot',true) ON CONFLICT DO NOTHING",
        [bot]
      );
      await c.query(
        "INSERT INTO provider_credentials (tenant_id,kind,provider,model,encrypted_secret,encryption_key_id,configuration) VALUES (app_tenant_id(),'embedding','openai','embed',$1,'test','{}'),(app_tenant_id(),'chat','openai','chat',$1,'test','{}') ON CONFLICT DO NOTHING",
        [encryptCredential('test-secret')]
      );
    });
    const auth = new AuthenticationService(db);
    handler = (request, store = storage) =>
      handleApiRequest(request, {
        auth,
        memberships: new MembershipService(db),
        limiter: new PostgresRateLimiter(db),
        mail: new DevelopmentMailAdapter(),
        database: db,
        storage: store,
        documentQueue: queue,
        rag: new RagService(db, new Resolver()),
        providers: new Resolver()
      });
  });

  afterAll(async () => {
    await db.close();
    await rm(localRoot, { recursive: true, force: true });
  });

  it('queues an authorized upload and indexes it without cross-tenant access', async () => {
    const login = await handler(
      new Request('https://app.test/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'upload@example.invalid', password: 'Upload password' })
      })
    );
    const cookies = login.headers.get('set-cookie')!;
    const session = cookies.match(/session=([^;]+)/)![1];
    const csrf = cookies.match(/csrf=([^;]+)/)![1]!;
    const form = new FormData();
    form.set('chatbotId', bot);
    form.set('file', new Blob(['Indexed through HTTP'], { type: 'text/markdown' }), 'guide.md');
    const upload = await handler(
      new Request(`https://app.test/v1/tenants/${tenantA}/documents`, {
        method: 'POST',
        headers: { cookie: `session=${session}; csrf=${csrf}`, 'x-csrf-token': csrf },
        body: form
      })
    );
    expect(upload.status).toBe(202);
    const value = (await upload.json()) as { id: string; status: string };
    expect(value.status).toBe('queued');
    expect(queue.jobs).toHaveLength(1);
    await new DocumentWorker(db, storage, new Resolver()).process(tenantA, user, value.id);
    const document = await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
      c.query<{ status: string; vectors: string }>(
        'SELECT d.status,count(e.id)::text AS vectors FROM documents d LEFT JOIN document_chunks c ON c.document_id=d.id LEFT JOIN embeddings e ON e.chunk_id=c.id WHERE d.id=$1 GROUP BY d.status',
        [value.id]
      )
    );
    expect(document.rows[0]).toMatchObject({ status: 'indexed', vectors: '1' });
    expect(
      (
        await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
          c.query(
            'SELECT step FROM workspace_milestones WHERE tenant_id=app_tenant_id() ORDER BY step'
          )
        )
      ).rows
    ).toEqual(expect.arrayContaining([{ step: 'upload' }, { step: 'indexing' }]));
    const forbidden = await handler(
      new Request(`https://app.test/v1/tenants/${tenantB}/documents`, {
        headers: { cookie: `session=${session}; csrf=${csrf}` }
      })
    );
    expect(forbidden.status).toBe(403);
  });

  it('imports an owner-reviewed page through the document worker and checks the exact allowed widget', async () => {
    const auth = new AuthenticationService(db),
      session = (await auth.login('upload@example.invalid', 'Upload password'))!;
    const csrf = crypto.randomUUID();
    const pub = (
      await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
        c.query('UPDATE chatbots SET allowed_domains=$1 WHERE id=$2 RETURNING public_id', [
          JSON.stringify(['https://docs.example.com']),
          bot
        ])
      )
    ).rows[0]!.public_id;
    let reads = 0;
    const app = 'https://console.example.com',
      api = 'https://api.example.com';
    const services = {
      auth,
      memberships: new MembershipService(db),
      limiter: new PostgresRateLimiter(db),
      mail: new DevelopmentMailAdapter(),
      database: db,
      config: { APP_BASE_URL: app, API_BASE_URL: api, NODE_ENV: 'test' as const },
      readPublicPage: async (url: string) => {
        reads++;
        return {
          url,
          html:
            '<main>Returns within fourteen days</main><script src="' +
            app +
            '/widget.js" data-api="' +
            api +
            '" data-bot="' +
            pub +
            '"></script>',
          title: undefined
        };
      }
    };
    const url = 'https://docs.example.com/start';
    const post = (path: string, data: object, tenant = tenantA, token: string = csrf) =>
      handleApiRequest(
        new Request(api + '/v1/tenants/' + tenant + '/website/' + path, {
          method: 'POST',
          headers: {
            cookie: 'session=' + session.token + '; csrf=' + csrf,
            'x-csrf-token': token,
            'content-type': 'application/json'
          },
          body: JSON.stringify(data)
        }),
        services
      );
    const valid = { url, authorized: true };
    expect((await post('preview', valid, tenantB)).status).toBe(403);
    expect((await post('preview', valid, tenantA, 'invalid')).status).toBe(403);
    expect((await post('preview', { url })).status).toBe(400);
    expect((await post('preview', { ...valid, url: 'https://127.0.0.1' })).status).toBe(400);
    expect(
      (await post('verify', { ...valid, chatbotId: bot, url: 'https://other.example.com' })).status
    ).toBe(409);
    expect(reads).toBe(0);
    const preview = await post('preview', valid);
    expect(preview.headers.get('cache-control')).toContain('no-store');
    const data = await preview.json();
    expect(data.text).toBe('Returns within fourteen days');
    const form = new FormData();
    form.set(
      'file',
      new File(['Source: ' + url + '\n\n' + data.text], data.filename, { type: 'text/plain' })
    );
    form.set('chatbotId', bot);
    const upload = await handler(
      new Request(api + '/v1/tenants/' + tenantA + '/documents', {
        method: 'POST',
        headers: { cookie: 'session=' + session.token + '; csrf=' + csrf, 'x-csrf-token': csrf },
        body: form
      })
    );
    expect(upload.status).toBe(202);
    const { id } = await upload.json();
    expect(
      (await new DocumentWorker(db, storage, new Resolver()).process(tenantA, user, id)).status
    ).toBe('indexed');
    const inspect = (tenantId: string) =>
      db.withTenantScope({ tenantId, userId: user }, (c) =>
        c.query(
          'SELECT dc.content FROM document_chunks dc JOIN embeddings e ON dc.id=e.chunk_id WHERE dc.document_id=$1',
          [id]
        )
      );
    expect((await inspect(tenantA)).rows[0]?.content).toContain('Returns within fourteen days');
    expect((await inspect(tenantB)).rows).toEqual([]);
    expect(await (await post('verify', { ...valid, chatbotId: bot })).json()).toMatchObject({
      found: true
    });
    expect(reads).toBe(2);
    const origin = new URL(url).origin;
    const start = () => post('challenge', { chatbotId: bot, origin });
    const { challenge } = await (await start()).json();
    expect(challenge).toBeTruthy();
    const poll = (tenant = tenantA) =>
      post('observation', { chatbotId: bot, origin, challenge }, tenant);
    expect((await poll(tenantB)).status).toBe(403);
    const observe = (value: string, from = origin) =>
      handleApiRequest(
        new Request(api + '/v1/public/chatbots/' + pub + '/startup', {
          method: 'POST',
          headers: { origin: from, 'content-type': 'application/json' },
          body: JSON.stringify({ challenge: value })
        }),
        services
      );
    expect((await observe(challenge, 'https://other.example.com')).status).toBe(403);
    expect((await observe(crypto.randomUUID())).status).toBe(204);
    expect(await (await poll()).json()).toEqual({ observedAt: null });
    for (const res of await Promise.all([observe(challenge), observe(challenge)]))
      expect(res.status).toBe(204);
    expect((await (await poll()).json()).observedAt).toBeTruthy();
    const audited = (tenantId: string) =>
      db.withTenantScope({ tenantId, userId: user }, (c) =>
        c.query("SELECT id FROM audit_logs WHERE action='widget.observed' AND target_id=$1", [bot])
      );
    expect((await audited(tenantA)).rows).toHaveLength(1);
    expect((await audited(tenantB)).rows).toHaveLength(0);
    const next = await (await start()).json();
    expect((await poll()).status).toBe(409);
    await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
      c.query("UPDATE widget_checks SET expires_at=now()-interval '1 minute' WHERE chatbot_id=$1", [
        bot
      ])
    );
    expect((await observe(next.challenge)).status).toBe(204);
    expect((await audited(tenantA)).rows).toHaveLength(1);
  });
  async function s3Fixture() {
    const s3 = await startS3TestServer();
    const config = loadConfig({
      APP_BASE_URL: 'http://app.test',
      API_BASE_URL: 'http://api.test',
      DATABASE_URL: databaseUrl!,
      STORAGE_DRIVER: 's3',
      S3_BUCKET: 'test-private',
      S3_REGION: 'us-east-1',
      S3_ENDPOINT: s3.endpoint,
      S3_FORCE_PATH_STYLE: 'true',
      S3_ACCESS_KEY_ID: 'fixture-id',
      S3_SECRET_ACCESS_KEY: 'fixture-secret'
    });
    const api = createPrivateStorage(config),
      workerStore = createPrivateStorage(config);
    const session = await new AuthenticationService(db).login(
      'upload@example.invalid',
      'Upload password'
    );
    const csrf = crypto.randomUUID();
    const headers = {
      cookie: 'session=' + session!.token + '; csrf=' + csrf,
      'x-csrf-token': csrf,
      'x-forwarded-for': crypto.randomUUID()
    };
    const call = (tenant: string, path: string, method = 'GET', body?: FormData) =>
      handler(
        new Request('https://app.test/v1/tenants/' + tenant + '/documents' + path, {
          method,
          headers,
          ...(body ? { body } : {})
        }),
        api
      );
    const chatbotId = crypto.randomUUID();
    await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
      c.query(
        "INSERT INTO chatbots(id,tenant_id,name,is_active) VALUES($1,app_tenant_id(),'Storage lifecycle test',true)",
        [chatbotId]
      )
    );
    const ask = () =>
      handler(
        new Request(
          'https://app.test/v1/tenants/' + tenantA + '/chatbots/' + chatbotId + '/playground',
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ question: 'What is in the storage handbook?' })
          }
        ),
        api
      );
    const upload = () => {
      const form = new FormData();
      form.set('chatbotId', chatbotId);
      form.set(
        'file',
        new Blob(['Private storage handbook'], { type: 'text/plain' }),
        'private.txt'
      );
      return call(tenantA, '', 'POST', form);
    };
    const row = async (id: string) =>
      db.withTenantScope(
        { tenantId: tenantA, userId: user },
        async (c) =>
          (
            await c.query(
              'SELECT d.status,d.storage_key,d.error_code,(SELECT count(*)::int FROM document_chunks dc JOIN embeddings e ON e.chunk_id=dc.id WHERE dc.document_id=d.id) AS vectors FROM documents d WHERE d.id=$1',
              [id]
            )
          ).rows[0]
      );
    return { s3, workerStore, call, upload, row, ask };
  }
  it('queues private processing outcomes only for subscribed tenants and real transitions', async () => {
    const { s3, workerStore, call, upload, row } = await s3Fixture();
    try {
      const scope = { tenantId: tenantA, userId: user };
      for (const tenantId of [tenantA, tenantB]) {
        await db.withTenantScope({ ...scope, tenantId }, (c) =>
          c.query(
            "INSERT INTO webhook_subscriptions(tenant_id,owner_id,endpoint,event_type,encrypted_key) SELECT app_tenant_id(),$1,$2,event,$3 FROM unnest(ARRAY['document.indexed','document.failed']) event",
            [
              user,
              'https://example.invalid/' + crypto.randomUUID(),
              encryptCredential(crypto.randomUUID())
            ]
          )
        );
      }
      const { id } = await (await upload()).json();
      const events = async (tenantId: string) =>
        (
          await db.withTenantScope({ ...scope, tenantId }, (c) =>
            c.query(
              "SELECT payload FROM webhook_deliveries WHERE payload->>'targetId'=$1 ORDER BY payload->>'action'",
              [id]
            )
          )
        ).rows.map((r) => r.payload);
      const worker = new DocumentWorker(db, workerStore, new Resolver());
      s3.fault.next = 'GET';
      await expect(worker.process(tenantA, user, id)).rejects.toThrow();
      expect(await events(tenantA)).toHaveLength(1);
      expect((await call(tenantA, '/' + id + '/retry', 'POST')).status).toBe(202);
      await worker.process(tenantA, user, id);
      expect(await row(id)).toMatchObject({ status: 'indexed', vectors: 1 });
      expect((await worker.process(tenantA, user, id)).status).toBe('already_indexed');
      await db.withTenantScope(scope, (c) =>
        c.query('UPDATE documents SET status=status WHERE id=$1', [id])
      );
      s3.fault.next = 'DELETE';
      expect((await call(tenantA, '/' + id, 'DELETE')).status).toBe(422);
      expect(await events(tenantA)).toEqual(
        ['document.failed', 'document.indexed'].map((action) => ({
          action,
          eventId: expect.any(String),
          tenantId: tenantA,
          targetId: id,
          occurredAt: expect.any(String)
        }))
      );
      expect(await events(tenantB)).toEqual([]);
      expect((await call(tenantA, '/' + id, 'DELETE')).status).toBe(204);
    } finally {
      await s3.close();
    }
  });
  it('uploads without an ACL, retries a worker read, lists the indexed document and deletes only its tenant object', async () => {
    const { s3, workerStore, call, upload, row, ask } = await s3Fixture();
    try {
      const created = await upload();
      expect(created.status).toBe(202);
      const { id } = await created.json();
      const key = 'tenants/' + tenantA + '/documents/' + id,
        path = '/test-private/' + key;
      expect(await row(id)).toMatchObject({ status: 'queued', storage_key: key });
      expect(s3.requests).toEqual([{ method: 'PUT', path, acl: false, signed: true }]);
      expect((await fetch(s3.endpoint + path)).status).toBe(403);
      const worker = new DocumentWorker(db, workerStore, new Resolver());
      s3.fault.next = 'GET';
      await expect(worker.process(tenantA, user, id)).rejects.toThrow();
      expect(await row(id)).toMatchObject({ status: 'failed', storage_key: key, vectors: 0 });
      expect((await call(tenantA, '/' + id + '/retry', 'POST')).status).toBe(202);
      expect(new TextDecoder().decode(await workerStore.get(key))).toBe('Private storage handbook');
      expect(await worker.process(tenantA, user, id)).toMatchObject({
        status: 'indexed',
        chunks: 1
      });
      expect(await row(id)).toMatchObject({ status: 'indexed', vectors: 1 });
      const listed = await call(tenantA, '');
      expect(listed.status).toBe(200);
      const item = ((await listed.json()) as { id: string }[]).find((d) => d.id === id);
      expect(item).toMatchObject({ id, status: 'indexed', filename: 'private.txt' });
      expect(item).not.toHaveProperty('storage_key');
      const retrieved = await ask();
      expect(retrieved.status).toBe(200);
      expect((await retrieved.json()).sources).toContainEqual(
        expect.objectContaining({ documentId: id, filename: 'private.txt' })
      );
      const other = await workerStore.put({
        tenantId: tenantB,
        documentId: id,
        contentType: 'text/plain',
        bytes: Buffer.from('other tenant')
      });
      const before = s3.requests.length;
      expect((await call(tenantB, '/' + id, 'DELETE')).status).toBe(403);
      expect(s3.requests).toHaveLength(before);
      s3.fault.next = 'DELETE';
      expect((await call(tenantA, '/' + id, 'DELETE')).status).toBe(422);
      expect(await row(id)).toMatchObject({ error_code: 'DELETE_FAILED', storage_key: key });
      expect((await call(tenantA, '/' + id, 'DELETE')).status).toBe(204);
      expect(await row(id)).toBeUndefined();
      await expect(workerStore.get(key)).rejects.toMatchObject({ name: 'NoSuchKey' });
      expect(new TextDecoder().decode(await workerStore.get(other.key))).toBe('other tenant');
    } finally {
      await s3.close();
    }
  });
  it('retains the exact cleanup key after an unconfirmed PUT and never indexes it', async () => {
    const { s3, workerStore, call, upload, row } = await s3Fixture();
    try {
      s3.fault.next = 'PUT';
      const count = queue.jobs.length;
      const response = await upload();
      expect(response.status).toBe(503);
      const { id } = await response.json(),
        key = 'tenants/' + tenantA + '/documents/' + id;
      expect(await row(id)).toMatchObject({
        status: 'failed',
        storage_key: key,
        error_code: 'UPLOAD_INCOMPLETE',
        vectors: 0
      });
      expect((await call(tenantA, '/' + id + '/retry', 'POST')).status).toBe(409);
      expect(queue.jobs).toHaveLength(count);
      await expect(
        new DocumentWorker(db, workerStore, new Resolver()).process(tenantA, user, id)
      ).rejects.toThrow('Upload was not confirmed');
      expect((await call(tenantA, '/' + id, 'DELETE')).status).toBe(204);
      await expect(workerStore.get(key)).rejects.toMatchObject({ name: 'NoSuchKey' });
    } finally {
      await s3.close();
    }
  });
  it('refuses to read or delete a key belonging to another tenant even if metadata is inconsistent', async () => {
    const { s3, workerStore, upload, call } = await s3Fixture();
    try {
      const response = await upload();
      expect(response.status).toBe(202);
      const { id } = await response.json();
      const otherKey = workerStore.keyFor(tenantB, id);
      await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
        c.query('UPDATE documents SET storage_key=$1 WHERE id=$2 AND tenant_id=app_tenant_id()', [
          otherKey,
          id
        ])
      );
      const before = s3.requests.length;
      await expect(
        new DocumentWorker(db, workerStore, new Resolver()).process(tenantA, user, id)
      ).rejects.toThrow('does not match its owner');
      expect((await call(tenantA, '/' + id, 'DELETE')).status).toBe(422);
      expect(s3.requests).toHaveLength(before);
      await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
        c.query('UPDATE documents SET storage_key=$1 WHERE id=$2 AND tenant_id=app_tenant_id()', [
          workerStore.keyFor(tenantA, id),
          id
        ])
      );
      expect((await call(tenantA, '/' + id, 'DELETE')).status).toBe(204);
    } finally {
      await s3.close();
    }
  });
});
