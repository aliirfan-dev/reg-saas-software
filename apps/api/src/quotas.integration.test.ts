import { meteredProviderCall, TokenBudgetExceeded } from './token-budget.js';
import { deliverOne } from './event-delivery.js';
import { capacitySummary } from './customer-health.js';
import { requestContext, providerUsage, loadOperations } from './operations.js';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createDatabase, type Database } from '@rag/database';
import { ProviderRegistry } from '@rag/rag';
import { encryptCredential, hashToken } from '@rag/security';
import { AuthenticationService } from './auth.js';
import { LocalPrivateStorage } from './local-storage.js';
import { DevelopmentMailAdapter, MembershipService } from './memberships.js';
import { RagService } from './rag-service.js';
import { handleApiRequest } from './routes.js';
import { PostgresRateLimiter } from './security.js';

describe('tenant plan quotas at the authenticated API', { timeout: 30_000 }, () => {
  let db: Database;
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error('Quota integration tests require PostgreSQL');
    db = createDatabase(process.env.DATABASE_URL);
    await db.query('SELECT 1');
    vi.stubEnv('CREDENTIAL_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.close();
  });

  async function fixture(limits: Record<string, number>, indexed = false) {
    const tenantId = randomUUID(),
      userId = randomUUID(),
      planId = randomUUID(),
      botId = randomUUID();
    const session = randomUUID(),
      csrf = randomUUID();
    const scope = { tenantId, userId };
    const dir = await mkdtemp(join(tmpdir(), 'rag-quota-'));
    const storage = new LocalPrivateStorage(dir);
    const providerHttp = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/embeddings'))
        return Response.json({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 3 } });
      return Response.json({
        choices: [{ message: { content: 'fixture completion' } }],
        usage: { prompt_tokens: 2, completion_tokens: 2 }
      });
    });
    const providers = new ProviderRegistry(providerHttp);
    const services = {
      auth: new AuthenticationService(db),
      memberships: new MembershipService(db),
      limiter: new PostgresRateLimiter(db),
      mail: new DevelopmentMailAdapter(),
      database: db,
      rag: new RagService(db, providers),
      storage
    };
    onTestFinished(async () => {
      const keys = await db.withTenantScope(scope, async (c) => {
        const keys = await c.query<{ storage_key: string }>(
          'SELECT storage_key FROM documents WHERE tenant_id=$1',
          [tenantId]
        );
        for (const table of [
          'audit_logs',
          'token_reservations',
          'usage_records',
          'conversations',
          'documents',
          'knowledge_sources',
          'chatbots',
          'provider_credentials',
          'subscriptions',
          'tenant_memberships'
        ])
          await c.query(`DELETE FROM ${table} WHERE tenant_id=$1`, [tenantId]);
        return keys.rows
          .map((row) => row.storage_key)
          .filter((key) => key.startsWith(tenantId + '/'));
      });
      for (const key of keys) await storage.remove(key);
      if (keys.length) await rmdir(join(dir, tenantId));
      await rmdir(dir);
      await db.query('DELETE FROM sessions WHERE user_id=$1', [userId]);
      await db.query('DELETE FROM tenants WHERE id=$1', [tenantId]);
      const cleanup = createDatabase(process.env.MIGRATION_DATABASE_URL!);
      try {
        await cleanup.query('DELETE FROM plans WHERE id=$1', [planId]);
      } finally {
        await cleanup.close();
      }
      await db.query('DELETE FROM users WHERE id=$1', [userId]);
      await db.query('DELETE FROM rate_limit_windows WHERE bucket_key=ANY($1::text[])', [
        ['chatbot', 'upload', 'playground'].map((k) => k + ':' + tenantId)
      ]);
    });
    await db.withTransaction(async (c) => {
      await c.query("INSERT INTO tenants (id,name,slug) VALUES ($1,'Quota verification',$2)", [
        tenantId,
        'quota-' + tenantId
      ]);
      await c.query("INSERT INTO users (id,email,password_hash) VALUES ($1,$2,'unused')", [
        userId,
        userId + '@example.invalid'
      ]);
      await c.query(
        "INSERT INTO sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
        [userId, hashToken(session)]
      );
      await c.query(
        "INSERT INTO plans (id,name,billing_interval,amount_cents,limits) VALUES ($1,$2,'monthly',0,$3)",
        [planId, 'quota-' + planId, limits]
      );
    });
    await db.withTenantScope(scope, async (c) => {
      await c.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES (app_tenant_id(),$1,'client_owner')",
        [userId]
      );
      await c.query(
        "INSERT INTO subscriptions(tenant_id,plan_id,status,starts_at,ends_at) VALUES (app_tenant_id(),$1,'active', now()-interval '1 hour',now()+interval '1 month')",
        [planId]
      );
      await c.query(
        "INSERT INTO chatbots(id,tenant_id,name,is_active) VALUES ($1,app_tenant_id(),'Quota bot',true)",
        [botId]
      );
      await c.query(
        "INSERT INTO provider_credentials(tenant_id,kind,provider,model,encrypted_secret,encryption_key_id) VALUES (app_tenant_id(),'embedding','openai','embed',$1,'test'),(app_tenant_id(),'chat','openai','chat',$1,'test')",
        [encryptCredential(randomUUID())]
      );
      if (indexed) {
        await c.query(
          `WITH src AS (INSERT INTO knowledge_sources(tenant_id,chatbot_id,name) VALUES(app_tenant_id(),$1,'test') RETURNING id),
          doc AS (INSERT INTO documents(tenant_id,knowledge_source_id,filename,storage_key,mime_type,byte_size,status) SELECT app_tenant_id(),id,'test.txt','test','text/plain',1,'indexed' FROM src RETURNING id),
          chunk AS (INSERT INTO document_chunks(tenant_id,document_id,chunk_index,content) SELECT app_tenant_id(),id,0,'test' FROM doc RETURNING id)
          INSERT INTO embeddings(tenant_id,chunk_id,provider,model,dimensions,embedding) SELECT app_tenant_id(),id,'openai','embed',2,'[1,0]'::vector FROM chunk`,
          [botId]
        );
      }
    });
    function post(path: string, body: FormData | Record<string, unknown>) {
      const headers = new Headers({
        cookie: `session=${session}; csrf=${csrf}`,
        'x-csrf-token': csrf,
        'x-forwarded-for': tenantId
      });
      if (!(body instanceof FormData)) headers.set('content-type', 'application/json');
      return handleApiRequest(
        new Request(`https://example.test/v1/tenants/${tenantId}/${path}`, {
          method: 'POST',
          headers,
          body: body instanceof FormData ? body : JSON.stringify(body)
        }),
        services
      );
    }
    const ask = (question = 'ask') => post('chatbots/' + botId + '/playground', { question });
    return { scope, post, ask, providerHttp, botId };
  }

  it('queues each reached boundary once under concurrent event ticks and rearms for the next term', async () => {
    const f = await fixture(
      { chatbots: 1, documents: 1, storageBytes: 1, tokens: 5, requests: 1 },
      true
    );
    const other = await fixture({ tokens: 5 });
    const tenant = f.scope.tenantId;
    const sql = (query: string, values: unknown[] = []) =>
      db.withTenantScope(f.scope, (c) => c.query(query, values));
    const expected = [
      'quota.chatbots_reached',
      'quota.documents_reached',
      'quota.storage_reached',
      'quota.tokens_reached',
      'quota.requests_reached'
    ];
    // The app cannot delete delivery history. Clean only this random fixture via the fixture owner.
    onTestFinished(async () => {
      const cleanup = createDatabase(process.env.MIGRATION_DATABASE_URL!);
      try {
        await cleanup.query('DELETE FROM webhook_deliveries WHERE tenant_id=$1', [tenant]);
        await cleanup.query('DELETE FROM webhook_subscriptions WHERE tenant_id=$1', [tenant]);
      } finally {
        await cleanup.close();
      }
    });
    await sql(
      "INSERT INTO webhook_subscriptions(tenant_id,owner_id,event_type,endpoint,encrypted_key) SELECT app_tenant_id(),app_user_id(),a,'https://example.invalid/limits',$2 FROM unnest($1::text[]) a",
      [expected, encryptCredential(randomUUID())]
    );
    const send = vi.fn(async () => 204);
    const tick = () => deliverOne(db, tenant, send);
    const events = async () =>
      (
        await sql('SELECT payload FROM webhook_deliveries WHERE tenant_id=app_tenant_id()')
      ).rows.map((r) => r.payload);
    await Promise.all([tick(), tick()]);
    expect((await events()).map((e) => e.action).sort()).toEqual(expected.slice(0, 3).sort());
    await sql(
      'INSERT INTO token_reservations(tenant_id,reserved_tokens) VALUES(app_tenant_id(),5)'
    );
    await Promise.all([tick(), tick(), tick()]);
    const rows = await events();
    expect(rows.map((e) => e.action).sort()).toEqual(expected.sort());
    expect(send).toHaveBeenCalledTimes(5);
    expect(
      (
        await sql(
          "SELECT count(*)::int AS delivered FROM webhook_deliveries WHERE tenant_id=app_tenant_id() AND state='delivered'"
        )
      ).rows[0]?.delivered
    ).toBe(5);
    await tick();
    expect(send).toHaveBeenCalledTimes(5);
    expect(
      (
        await db.withTenantScope(other.scope, (c) =>
          c.query('SELECT id FROM webhook_deliveries WHERE tenant_id=$1', [tenant])
        )
      ).rows
    ).toEqual([]);
    await sql(
      "UPDATE subscriptions SET starts_at=now()-interval '30 minutes' WHERE tenant_id=app_tenant_id()"
    );
    await tick();
    expect(await events()).toHaveLength(10);
  });
  it('reports resource headroom using the billing period and outstanding reservations', async () => {
    const f = await fixture(
      { tokens: 100, requests: 5, chatbots: 2, documents: 3, storageBytes: 20 },
      true
    );
    const result = await db.withTenantScope(f.scope, async (c) => {
      await c.query(
        "INSERT INTO token_reservations(tenant_id,reserved_tokens,created_at) VALUES(app_tenant_id(),35,now()),(app_tenant_id(),100,now()-interval '3 hours')"
      );
      return capacitySummary(c);
    });
    expect(result.reservedTokens).toBe('35');
    expect(result.resources).toEqual([
      { resource: 'chatbots', used: '1', limit: 2, remaining: '1' },
      { resource: 'documents', used: '1', limit: 3, remaining: '2' },
      { resource: 'storageBytes', used: '1', limit: 20, remaining: '19' },
      { resource: 'requests', used: '1', limit: 5, remaining: '4' },
      { resource: 'tokens', used: '35', limit: 100, remaining: '65' }
    ]);
  });
  it('withholds an unrelated weak positive Gemini match before calling the chat model', async () => {
    const f = await fixture({}, true);
    await db.withTenantScope(f.scope, async (c) => {
      await c.query(
        "UPDATE provider_credentials SET provider='gemini',model='gemini-embedding-001' WHERE kind='embedding' AND tenant_id=app_tenant_id()"
      );
      await c.query(
        "UPDATE embeddings SET provider='gemini',model='gemini-embedding-001' WHERE tenant_id=app_tenant_id()"
      );
    });
    f.providerHttp.mockImplementationOnce(async () => Response.json({ totalTokens: 4 }));
    f.providerHttp.mockImplementationOnce(async () =>
      Response.json({ embedding: { values: [0.47, 0.883] } })
    );
    const response = await f.ask('unrelated question');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'no_context',
      answer: null,
      sources: []
    });
    expect(f.providerHttp).toHaveBeenCalledTimes(2);
  });

  it('persists playground questions, and only persists an assistant message for an actual answer', async () => {
    for (const indexed of [true, false]) {
      const f = await fixture({}, indexed);
      const response = await f.ask('playground history check');
      expect(response.status).toBe(200);
      const answer = await response.json();
      expect(answer.status).toBe(indexed ? 'answered' : 'no_context');
      expect(
        (
          await db.withTenantScope(f.scope, (c) =>
            c.query(
              "SELECT step FROM workspace_milestones WHERE tenant_id=app_tenant_id() AND step='conversation'"
            )
          )
        ).rows
      ).toEqual(indexed ? [{ step: 'conversation' }] : []);
      const rows = await db.withTenantScope(f.scope, (c) =>
        c.query(
          'SELECT role,content FROM messages WHERE tenant_id=app_tenant_id() AND conversation_id=$1 ORDER BY role',
          [answer.conversationId]
        )
      );
      expect(rows.rows).toEqual([
        ...(indexed ? [{ role: 'assistant', content: answer.answer }] : []),
        { role: 'user', content: 'playground history check' }
      ]);
    }
  });

  it('limits playground retrieval to eligible documents and excludes memory for single-source tests', async () => {
    const f = await fixture({}, true),
      foreign = await fixture({}, true);
    const source = async (test: typeof f) =>
      (
        await db.withTenantScope(test.scope, (c) =>
          c.query('SELECT id FROM knowledge_sources WHERE chatbot_id=$1', [test.botId])
        )
      ).rows[0]!.id;
    const sourceId = await source(f);
    const otherSource = await db.withTenantScope(f.scope, async (c) => {
      await c.query('UPDATE chatbots SET personal_memory_enabled=true WHERE id=$1', [f.botId]);
      await c.query(
        "INSERT INTO agent_memories(tenant_id,memory_scope,owner_user_id,title,content,expires_at,consented_by,created_by) VALUES(app_tenant_id(),'user',app_user_id(),'test','private context',now()+interval '1 day',app_user_id(),app_user_id())"
      );
      await c.query(
        `WITH extra AS (INSERT INTO document_chunks(tenant_id,document_id,chunk_index,content)
        SELECT app_tenant_id(),id,1,'extra passage' FROM documents WHERE knowledge_source_id=$1 RETURNING id)
        INSERT INTO embeddings(tenant_id,chunk_id,provider,model,dimensions,embedding)
        SELECT app_tenant_id(),id,'openai','embed',2,'[0.95,0.05]'::vector FROM extra`,
        [sourceId]
      );
      return (
        await c.query(`WITH peer AS (INSERT INTO chatbots(tenant_id,name) VALUES(app_tenant_id(),'Other bot') RETURNING id)
        INSERT INTO knowledge_sources(tenant_id,chatbot_id,name) SELECT app_tenant_id(),id,'restricted' FROM peer RETURNING id`)
      ).rows[0]!.id;
    });
    const ask = (retrieval: unknown, capturePersonalMemory = false) =>
      f.post('chatbots/' + f.botId + '/playground', {
        question: 'test',
        retrieval,
        capturePersonalMemory
      });
    for (const retrieval of [
      { maxChunks: 0 },
      { maxChunks: 9 },
      { maxChunks: 1.5 },
      { sourceId: 'bad' },
      { tenantId: foreign.scope.tenantId }
    ])
      expect((await ask(retrieval)).status).toBe(400);
    expect((await ask({ sourceId }, true)).status).toBe(400);
    for (const id of [otherSource, await source(foreign)])
      expect((await ask({ sourceId: id })).status).toBe(404);
    expect(f.providerHttp).not.toHaveBeenCalled();
    const result = await (await ask({ sourceId, maxChunks: 1 })).json();
    expect(result).toMatchObject({
      status: 'answered',
      memorySources: [],
      sources: [{ filename: 'test.txt' }]
    });
    expect(String(f.providerHttp.mock.calls[1]?.[1]?.body)).not.toContain('private context');
    const normal = await (await f.ask('test')).json();
    expect(normal.sources).toHaveLength(2);
    expect(normal.memorySources).toMatchObject([{ scope: 'user', title: 'test' }]);
    expect((await (await ask({ includeMemories: false })).json()).memorySources).toEqual([]);
  });
  it('only creates assistant copies using active chat credentials in the same workspace', async () => {
    const f = await fixture({}),
      other = await fixture({});
    const id = async (test: typeof f, kind: string) =>
      (
        await db.withTenantScope(test.scope, (c) =>
          c.query('SELECT id FROM provider_credentials WHERE kind=$1', [kind])
        )
      ).rows[0]!.id;
    const copy = (chatProviderCredentialId: string) =>
      f.post('chatbots', {
        name: 'Copy',
        responseStyle: 'technical',
        instructions: 'Use the documentation',
        chatProviderCredentialId
      });
    expect((await copy(await id(other, 'chat'))).status).toBe(422);
    expect((await copy(await id(f, 'embedding'))).status).toBe(422);
    const chat = await id(f, 'chat');
    const response = await copy(chat);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      chat_provider_credential_id: chat,
      is_active: false,
      allowed_domains: [],
      workspace_memory_enabled: false,
      response_style: 'technical'
    });
  });
  it('uses only the chat provider credential selected by this chatbot', async () => {
    const f = await fixture({}, true);
    const selectedProviderId = randomUUID();
    await db.withTenantScope(f.scope, async (c) => {
      await c.query(
        "INSERT INTO provider_credentials(id,tenant_id,kind,provider,model,encrypted_secret,encryption_key_id) VALUES($1,app_tenant_id(),'chat','gemini','gemini-agent-model',$2,'test')",
        [selectedProviderId, encryptCredential('scoped-gemini-test-key')]
      );
      await c.query('UPDATE chatbots SET chat_provider_credential_id=$2 WHERE id=$1', [
        f.botId,
        selectedProviderId
      ]);
    });
    f.providerHttp.mockImplementation(async (url) => {
      if (String(url).includes('/models/gemini-agent-model:generateContent'))
        return Response.json({
          candidates: [{ content: { parts: [{ text: 'Selected chatbot model answer' }] } }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 }
        });
      if (String(url).endsWith('/embeddings'))
        return Response.json({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 3 } });
      return Response.json({
        choices: [{ message: { content: 'The workspace default must not answer' } }],
        usage: { prompt_tokens: 2, completion_tokens: 2 }
      });
    });
    const response = await f.ask('Use this chatbot selected provider');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'answered',
      answer: 'Selected chatbot model answer'
    });
    expect(
      f.providerHttp.mock.calls.some(([url]) =>
        String(url).includes('/models/gemini-agent-model:generateContent')
      )
    ).toBe(true);
    expect(
      f.providerHttp.mock.calls.some(([url]) => String(url).includes('/chat/completions'))
    ).toBe(false);
  });

  it('ignores a legacy scheduled term cancelled before it started', async () => {
    const f = await fixture({ chatbots: 2 }, true);
    await db.withTenantScope(f.scope, (c) =>
      c.query(`INSERT INTO subscriptions(tenant_id,plan_id,status,starts_at,ends_at,created_at,updated_at)
      SELECT tenant_id,plan_id,'cancelled',now()-interval '5 minutes',ends_at,now()-interval '1 day',now()-interval '1 hour'
      FROM subscriptions WHERE tenant_id=app_tenant_id()`)
    );
    expect((await f.post('chatbots', { name: 'Replacement' })).status).toBe(201);
    expect((await f.ask()).status).toBe(200);
  });

  it('honors a later legacy undated suspension for both resources and provider work', async () => {
    const f = await fixture({ chatbots: 2 }, true);
    await db.withTenantScope(f.scope, (c) =>
      c.query("INSERT INTO subscriptions(tenant_id,status) VALUES(app_tenant_id(),'suspended')")
    );
    expect((await f.post('chatbots', { name: 'Suspended' })).status).toBe(429);
    expect((await f.ask()).status).toBe(429);
    expect(f.providerHttp).not.toHaveBeenCalled();
  });

  it('counts the first reservation in the new term after a transaction crosses its boundary', async () => {
    const f = await fixture({ requests: 1 });
    let first = true;
    const crossing: Database = {
      ...db,
      withTenantScope: (scope, fn) =>
        db.withTenantScope(scope, async (c) => {
          if (first) {
            first = false;
            await c.query(
              "UPDATE subscriptions SET starts_at=transaction_timestamp()+interval '1 microsecond' WHERE tenant_id=app_tenant_id()"
            );
          }
          return fn(c);
        })
    };
    const dispatch = () =>
      meteredProviderCall(
        crossing,
        f.scope,
        { kind: 'embedding', provider: 'fixture', model: 'fixture' },
        1,
        async () => ({ inputTokens: 1 })
      );
    await dispatch();
    expect(
      (
        await db.withTenantScope(f.scope, (c) =>
          c.query(`SELECT u.created_at>=s.starts_at AS in_period FROM usage_records u
      JOIN subscriptions s ON s.tenant_id=u.tenant_id WHERE u.tenant_id=app_tenant_id()`)
        )
      ).rows[0]?.in_period
    ).toBe(true);
    await expect(dispatch()).rejects.toBeInstanceOf(TokenBudgetExceeded);
  });

  it('excludes usage one microsecond before the effective period', async () => {
    const f = await fixture({ requests: 1 });
    await db.withTenantScope(f.scope, async (c) => {
      await c.query(
        "UPDATE subscriptions SET starts_at=date_trunc('millisecond',statement_timestamp())-interval '1 second'+interval '500 microseconds' WHERE tenant_id=app_tenant_id()"
      );
      await c.query(`INSERT INTO usage_records(tenant_id,kind,outcome,provider,model,created_at)
        SELECT tenant_id,'embedding','succeeded','fixture','fixture',starts_at-interval '1 microsecond' FROM subscriptions WHERE tenant_id=app_tenant_id()`);
    });
    const dispatch = () =>
      meteredProviderCall(
        db,
        f.scope,
        { kind: 'embedding', provider: 'fixture', model: 'fixture' },
        1,
        async () => ({ inputTokens: 1 })
      );
    expect(await dispatch()).toEqual({ inputTokens: 1 });
    await expect(dispatch()).rejects.toBeInstanceOf(TokenBudgetExceeded);
  });

  it('charges unreserved work to its authorization period even if the provider finishes in the next term', async () => {
    const f = await fixture({});
    await meteredProviderCall(
      db,
      f.scope,
      { kind: 'embedding', provider: 'fixture', model: 'fixture' },
      1,
      async () => {
        await db.withTenantScope(f.scope, (c) =>
          c.query(`INSERT INTO subscriptions(tenant_id,plan_id,status,starts_at)
        SELECT tenant_id,plan_id,'active',clock_timestamp() FROM subscriptions WHERE tenant_id=app_tenant_id()`)
        );
        return { inputTokens: 1 };
      }
    );
    expect(
      (
        await db.withTenantScope(f.scope, (c) =>
          c.query(`SELECT u.created_at < max(s.starts_at) AS prior_period FROM usage_records u
      JOIN subscriptions s ON s.tenant_id=u.tenant_id WHERE u.tenant_id=app_tenant_id() GROUP BY u.id`)
        )
      ).rows[0]?.prior_period
    ).toBe(true);
  });

  it('keeps current resource and provider access while a future term is queued', async () => {
    const f = await fixture({ chatbots: 2 }, true);
    await db.withTenantScope(f.scope, (c) =>
      c.query(`INSERT INTO subscriptions(tenant_id,plan_id,status,starts_at,ends_at)
      SELECT tenant_id,plan_id,'active',ends_at,ends_at+interval '1 month'
      FROM subscriptions WHERE tenant_id=app_tenant_id()`)
    );
    expect((await f.post('chatbots', { name: 'Paid current term' })).status).toBe(201);
    expect((await f.ask()).status).toBe(200);
    expect(f.providerHttp).toHaveBeenCalled();
  });
  it('requires an assigned plan for production resources and provider work', async () => {
    const f = await fixture({});
    await db.withTenantScope(f.scope, (c) =>
      c.query('DELETE FROM subscriptions WHERE tenant_id=app_tenant_id()')
    );
    vi.stubEnv('NODE_ENV', 'production');
    try {
      expect((await f.post('chatbots', { name: 'Unassigned' })).status).toBe(429);
      const form = new FormData();
      form.set('file', new Blob(['test'], { type: 'text/plain' }), 'test.txt');
      expect((await f.post('documents', form)).status).toBe(429);
      expect((await f.ask()).status).toBe(429);
      expect(f.providerHttp).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('records upstream rate limits, retains ambiguous holds and reports scoped usage alerts', async () => {
    const f = await fixture({ tokens: 1024 }),
      other = await fixture({});
    f.providerHttp.mockResolvedValueOnce(
      Response.json({ error: { message: 'private diagnostics' } }, { status: 429 })
    );
    const response = await f.ask();
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'PROVIDER_RATE_LIMITED' });
    expect(
      (
        await db.withTenantScope(f.scope, (c) =>
          c.query(
            "SELECT a.action,a.metadata FROM audit_logs a JOIN usage_records u ON (u.tenant_id,u.id)=(a.tenant_id,a.target_id) WHERE a.tenant_id=app_tenant_id() AND a.target_type='usage_record'"
          )
        )
      ).rows
    ).toEqual([{ action: 'usage.rate_limited', metadata: {} }]);
    const ops = loadOperations({ PROVIDER_ALERT_REQUESTS: '1' });
    const summary = await providerUsage(db, f.scope, ops);
    expect(summary.groups).toEqual([
      expect.objectContaining({
        provider: 'openai',
        kind: 'embedding',
        requests: 1,
        rate_limits: 1,
        rateLimitAlert: true,
        requestAlert: true,
        tokenAlert: false
      })
    ]);
    expect((await providerUsage(db, other.scope, ops)).groups).toEqual([]);
    expect(
      (
        await db.withTenantScope(f.scope, (c) =>
          c.query('SELECT id FROM token_reservations WHERE tenant_id=app_tenant_id()')
        )
      ).rows
    ).toHaveLength(1);
  });
  it.each(['expired', 'suspended'])(
    'denies resource creation and provider requests for a %s subscription',
    async (state) => {
      const f = await fixture({});
      await db.withTenantScope(f.scope, (c) =>
        c.query(
          state === 'expired'
            ? "UPDATE subscriptions SET ends_at=now()-interval '1 minute' WHERE tenant_id=app_tenant_id()"
            : "UPDATE subscriptions SET status='suspended' WHERE tenant_id=app_tenant_id()"
        )
      );
      const upload = new FormData();
      upload.set('file', new Blob(['acceptance'], { type: 'text/plain' }), 'acceptance.txt');
      for (const response of [
        await f.post('chatbots', { name: 'Acceptance' }),
        await f.post('documents', upload),
        await f.ask()
      ])
        expect(response.status).toBe(429);
      expect(f.providerHttp).not.toHaveBeenCalled();
    }
  );

  it('checks document count and storage against one plan after both quota locks are available', async () => {
    const f = await fixture({ documents: 1, storageBytes: 0 });
    let upload: Promise<Response> | undefined;
    await db.withTenantScope(f.scope, async (c) => {
      await c.query(
        "SELECT pg_advisory_xact_lock(hashtext(app_tenant_id()::text||':storageBytes'))"
      );
      const form = new FormData();
      form.set('file', new Blob(['test'], { type: 'text/plain' }), 'test.txt');
      upload = f.post('documents', form);
      await vi.waitFor(
        async () => {
          const waiting =
            await c.query(`SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS blocked`);
          expect(waiting.rows[0]?.blocked).toBe(true);
        },
        { timeout: 5000 }
      );
      await c.query(`UPDATE plans SET limits='{"documents":0,"storageBytes":100}'::jsonb
        WHERE id IN (SELECT plan_id FROM subscriptions WHERE tenant_id=app_tenant_id())`);
      // Editing a catalog price no longer changes an assigned revision. Replace
      // the effective term while the upload is waiting, as the admin API does.
      await c.query(
        'UPDATE subscriptions SET ends_at=statement_timestamp() WHERE tenant_id=app_tenant_id()'
      );
      await c.query(`INSERT INTO subscriptions(tenant_id,plan_id,status,starts_at)
        SELECT tenant_id,plan_id,'active',ends_at FROM subscriptions WHERE tenant_id=app_tenant_id()`);
    });
    const response = await upload!;
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ resource: 'documents' });
  });

  it('serializes chatbot creation at the last available slot', async () => {
    const f = await fixture({ chatbots: 2 });
    const responses = await Promise.all([
      f.post('chatbots', { name: 'One' }),
      f.post('chatbots', { name: 'Two' })
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 429]);
    expect(await responses.find((r) => r.status === 429)!.json()).toMatchObject({
      error: 'PLAN_LIMIT_EXCEEDED',
      resource: 'chatbots'
    });
  });

  it.each([
    { limits: { documents: 1 }, resource: 'documents' },
    { limits: { storageBytes: 4 }, resource: 'storageBytes' }
  ])(
    'admits only one concurrent upload at the $resource boundary',
    async ({ limits, resource }) => {
      const f = await fixture(limits as Record<string, number>);
      const upload = () => {
        const form = new FormData();
        form.set('file', new Blob(['1234'], { type: 'text/plain' }), 'test.txt');
        return f.post('documents', form);
      };
      const responses = await Promise.all([upload(), upload()]);
      expect(responses.map((r) => r.status).sort()).toEqual([202, 429]);
      expect(await responses.find((r) => r.status === 429)!.json()).toMatchObject({
        error: 'PLAN_LIMIT_EXCEEDED',
        resource
      });
      const totals = await db.withTenantScope(f.scope, (c) =>
        c.query(
          'SELECT count(*)::int AS documents,sum(byte_size)::int AS bytes FROM documents WHERE tenant_id=app_tenant_id()'
        )
      );
      expect(totals.rows[0]).toEqual({ documents: 1, bytes: 4 });
    }
  );

  it.each([
    { resource: 'requests', limit: 1 },
    { resource: 'tokens', limit: 3 }
  ])(
    'serializes concurrent questions at the $resource boundary and isolates tenants and periods',
    async ({ resource, limit }) => {
      const a = await fixture({ [resource]: limit }),
        b = await fixture({ [resource]: limit });
      await db.withTenantScope(a.scope, (c) =>
        c.query(
          "INSERT INTO usage_records(tenant_id,kind,outcome,provider,model,input_tokens,created_at) VALUES (app_tenant_id(),'embedding','succeeded','openai','embed',999,now()-interval '2 hours')"
        )
      );
      const responses = await Promise.all([a.ask(), a.ask()]);
      expect(responses.map((r) => r.status).sort()).toEqual([200, 429]);
      expect(await responses.find((r) => r.status === 429)!.json()).toEqual({
        error: 'USAGE_QUOTA_EXCEEDED'
      });
      expect(a.providerHttp).toHaveBeenCalledTimes(1);
      expect((await b.ask()).status).toBe(200);
    }
  );

  it('settles an in-flight receipt on disconnect and suppresses subsequent provider reservations', async () => {
    const f = await fixture({ tokens: 4096 }, true);
    const control = new AbortController();
    f.providerHttp.mockImplementationOnce(async () => {
      control.abort();
      return Response.json({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 3 } });
    });
    const result = await requestContext.run({ id: randomUUID(), signal: control.signal }, () =>
      f.ask()
    );
    expect(result.status).toBe(422);
    expect(f.providerHttp).toHaveBeenCalledTimes(1);
    const { rows } = await db.withTenantScope(f.scope, (c) =>
      c.query(
        'SELECT (SELECT count(*)::int FROM token_reservations WHERE tenant_id=app_tenant_id()) AS holds,(SELECT sum(input_tokens)::int FROM usage_records WHERE tenant_id=app_tenant_id()) AS tokens'
      )
    );
    expect(rows).toEqual([{ holds: 0, tokens: 3 }]);
  });

  it('counts embedding and completion as separate provider requests', async () => {
    const f = await fixture({ requests: 1 }, true);
    expect((await f.ask()).status).toBe(429);
    expect(f.providerHttp).toHaveBeenCalledTimes(1);
    const totals = await db.withTenantScope(f.scope, (c) =>
      c.query(
        'SELECT kind,input_tokens,duration_ms FROM usage_records WHERE tenant_id=app_tenant_id()'
      )
    );
    expect(totals.rows).toHaveLength(1);
    expect(totals.rows[0]).toMatchObject({ kind: 'embedding', input_tokens: 3 });
    expect(totals.rows[0]?.duration_ms).toEqual(expect.any(Number));
  });

  it('rejects the seven-token workflow under a six-token ceiling before completion', async () => {
    const f = await fixture({ tokens: 6 }, true);
    expect((await f.ask('test')).status).toBe(429);
    expect((await f.ask('test')).status).toBe(429);
    expect(f.providerHttp).toHaveBeenCalledTimes(1);
    const usage = await db.withTenantScope(f.scope, (c) =>
      c.query(
        'SELECT sum(input_tokens+output_tokens)::int AS tokens FROM usage_records WHERE tenant_id=app_tenant_id()'
      )
    );
    expect(usage.rows[0]?.tokens).toBe(3);
  });

  it('holds the allowance when the provider omits usage', async () => {
    const f = await fixture({ tokens: 100 });
    f.providerHttp.mockImplementationOnce(async () =>
      Response.json({ data: [{ embedding: [1, 0] }] })
    );
    expect((await f.ask()).status).toBe(422);
    expect((await f.ask()).status).toBe(429);
    expect(f.providerHttp).toHaveBeenCalledTimes(1);
    const result = await db.withTenantScope(f.scope, (c) =>
      c.query(
        'SELECT r.reserved_tokens::int,u.failure_code,u.duration_ms FROM token_reservations r JOIN usage_records u ON u.id=r.id WHERE r.tenant_id=app_tenant_id()'
      )
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      reserved_tokens: 100,
      failure_code: 'USAGE_UNCONFIRMED'
    });
    expect(result.rows[0]?.duration_ms).toEqual(expect.any(Number));
    expect(
      (
        await db.withTenantScope(f.scope, (c) =>
          c.query(
            "SELECT a.action,a.metadata FROM audit_logs a JOIN usage_records u ON (u.tenant_id,u.id)=(a.tenant_id,a.target_id) WHERE a.tenant_id=app_tenant_id() AND a.target_type='usage_record'"
          )
        )
      ).rows
    ).toEqual([{ action: 'usage.unconfirmed', metadata: {} }]);
  });

  it.each([0, 1])(
    'reconciles provider usage at the ceiling plus %i and withholds an over-budget answer',
    async (extra) => {
      const limit = 1024;
      const f = await fixture({ tokens: limit }, true);
      f.providerHttp.mockImplementationOnce(async () =>
        Response.json({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 3 } })
      );
      f.providerHttp.mockImplementationOnce(async (_url, init) => {
        const sent = JSON.parse(String(init?.body));
        expect(sent.max_completion_tokens).toBeGreaterThan(0);
        expect(sent.max_completion_tokens).toBeLessThan(limit - 3);
        return Response.json({
          choices: [{ message: { content: 'receipt test' } }],
          usage: {
            prompt_tokens: limit - 3 - sent.max_completion_tokens,
            completion_tokens: sent.max_completion_tokens + extra
          }
        });
      });
      const response = await f.ask();
      expect(response.status).toBe(extra ? 429 : 200);
      if (extra) expect(await response.json()).toEqual({ error: 'USAGE_QUOTA_EXCEEDED' });
      expect((await f.ask()).status).toBe(429);
      const total = await db.withTenantScope(f.scope, (c) =>
        c.query(
          'SELECT sum(input_tokens+output_tokens)::int AS tokens FROM usage_records WHERE tenant_id=app_tenant_id()'
        )
      );
      expect(total.rows[0]?.tokens).toBe(limit + extra);
    }
  );
});
