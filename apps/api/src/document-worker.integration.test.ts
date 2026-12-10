import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { startDocumentWorker } from './document-queue.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, documentLockKey, type Database } from '@rag/database';
import { encryptCredential } from '@rag/security';
import type { PrivateObjectStorage, ProviderResolver, ProviderRuntime } from '@rag/rag';
import { DocumentWorker } from './document-worker.js';
import { RagService } from './rag-service.js';

const databaseUrl = process.env.DATABASE_URL;
const live = databaseUrl ? describe : describe.skip;
const tenantA = '51515151-5151-4515-8515-515151515151';
const tenantB = '52525252-5252-4525-8525-525252525252';
const user = '53535353-5353-4535-8535-535353535353';
const botA = '54545454-5454-4545-8545-545454545454';
const botB = '55555555-5555-4555-8555-555555555555';

class MemoryStorage implements PrivateObjectStorage {
  readonly objects = new Map<string, Uint8Array>();
  keyFor(tenantId: string, documentId: string) {
    return tenantId + '/' + documentId;
  }
  async put(input: {
    tenantId: string;
    documentId: string;
    contentType: string;
    bytes: Uint8Array;
  }) {
    const key = this.keyFor(input.tenantId, input.documentId);
    this.objects.set(key, input.bytes);
    return { key, size: input.bytes.byteLength, contentType: input.contentType };
  }
  async get(key: string) {
    const value = this.objects.get(key);
    if (!value) throw new Error('Private object not found');
    return value;
  }
  async remove(key: string) {
    this.objects.delete(key);
  }
}

class FixedProvider implements ProviderRuntime {
  constructor(private readonly fail = false) {}
  async embed(input: { text: string[] }) {
    if (this.fail) throw new Error('Provider unavailable');
    return { vectors: input.text.map(() => [0.1, 0.2, 0.3]), inputTokens: input.text.length };
  }
  async answer() {
    if (this.fail) throw new Error('Provider unavailable');
    return { text: 'Grounded answer', inputTokens: 3, outputTokens: 2 };
  }
}

class FixedResolver implements ProviderResolver {
  constructor(private readonly provider: ProviderRuntime) {}
  resolve() {
    return this.provider;
  }
}

live('document worker and RAG integration', () => {
  let db: Database;
  let storage: MemoryStorage;
  let worker: DocumentWorker;

  beforeAll(async () => {
    process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
    db = createDatabase(databaseUrl!);
    storage = new MemoryStorage();
    worker = new DocumentWorker(db, storage, new FixedResolver(new FixedProvider()));
    await db.query(
      "INSERT INTO tenants (id,name,slug) VALUES ($1,'Worker A','worker-a'),($2,'Worker B','worker-b') ON CONFLICT DO NOTHING",
      [tenantA, tenantB]
    );
    await db.query(
      "INSERT INTO users (id,email,password_hash) VALUES ($1,'worker@example.invalid','hash') ON CONFLICT DO NOTHING",
      [user]
    );
    await db.withTenantScope({ tenantId: tenantA, userId: user }, async (c) => {
      await c.query(
        "INSERT INTO chatbots (id,tenant_id,name,is_active) VALUES ($1,app_tenant_id(),'A Bot',true) ON CONFLICT DO NOTHING",
        [botA]
      );
      await c.query(
        "INSERT INTO provider_credentials (tenant_id,kind,provider,model,encrypted_secret,encryption_key_id,configuration) VALUES (app_tenant_id(),'embedding','openai','embed-model',$1,'test','{}'),(app_tenant_id(),'chat','openai','chat-model',$1,'test','{}') ON CONFLICT DO NOTHING",
        [encryptCredential('test-secret')]
      );
    });
    await db.withTenantScope({ tenantId: tenantB, userId: user }, (c) =>
      c.query(
        "INSERT INTO chatbots (id,tenant_id,name,is_active) VALUES ($1,app_tenant_id(),'B Bot',true) ON CONFLICT DO NOTHING",
        [botB]
      )
    );
  });

  afterAll(async () => db.close());

  async function createDocument(tenantId: string, chatbotId: string, text: string) {
    return db.withTenantScope({ tenantId, userId: user }, async (c) => {
      const source = await c.query<{ id: string }>(
        'INSERT INTO knowledge_sources (tenant_id,chatbot_id,name) VALUES (app_tenant_id(),$1,$2) RETURNING id',
        [chatbotId, 'guide.txt']
      );
      const document = await c.query<{ id: string }>(
        "INSERT INTO documents (tenant_id,knowledge_source_id,storage_key,filename,mime_type,byte_size,status) VALUES (app_tenant_id(),$1,'pending','guide.txt','text/plain',$2,'queued') RETURNING id",
        [source.rows[0]!.id, text.length]
      );
      const id = document.rows[0]!.id;
      const stored = await storage.put({
        tenantId,
        documentId: id,
        contentType: 'text/plain',
        bytes: new TextEncoder().encode(text)
      });
      await c.query('UPDATE documents SET storage_key=$1 WHERE id=$2', [stored.key, id]);
      return id;
    });
  }

  async function snapshot(id: string, tenantId = tenantA) {
    return db.withTenantScope(
      { tenantId, userId: user },
      async (c) =>
        (
          await c.query(
            "SELECT status,progress,(SELECT count(*)::int FROM document_chunks WHERE document_id=d.id) AS chunks,(SELECT count(*)::int FROM embeddings e JOIN document_chunks c ON c.id=e.chunk_id WHERE c.document_id=d.id AND (e.embedding <=> '[0.1,0.2,0.3]'::vector)<0.001) AS usable,(SELECT count(*)::int FROM usage_records WHERE document_id=d.id AND kind='embedding') AS receipts FROM documents d WHERE id=$1",
            [id]
          )
        ).rows[0]
    );
  }
  it('redelivers a job after the owning process dies and finishes indexing on a restarted worker', async () => {
    const url = process.env.QUEUE_URL;
    if (!url) throw new Error('Crash recovery test requires Redis');
    const prefix = 'worker-recovery-' + crypto.randomUUID();
    const id = await createDocument(tenantA, botA, 'Verified crash recovery handbook.');
    const other = await createDocument(tenantB, botB, 'Independent workspace.');
    const connection = new Redis(url, { maxRetriesPerRequest: null });
    const queue = new Queue('document-processing', { connection, prefix });
    const child = fork(
      fileURLToPath(new URL('./fixtures/interrupted-document-worker.ts', import.meta.url)),
      [prefix],
      { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }
    );
    const exit = once(child, 'exit');
    let restarted: ReturnType<typeof startDocumentWorker> | undefined;
    try {
      const claimed = once(child, 'message', { signal: AbortSignal.timeout(20000) });
      await queue.add(
        'process-document',
        { tenantId: tenantA, userId: user, documentId: id },
        { jobId: id, attempts: 3, removeOnComplete: true }
      );
      expect((await Promise.race([claimed, exit]))[0]).toBe('extracting');
      expect(await snapshot(id)).toMatchObject({ status: 'extracting', chunks: 0, usable: 0 });
      child.kill('SIGKILL');
      await exit;
      restarted = startDocumentWorker(
        url,
        new DocumentWorker(db, storage, new FixedResolver(new FixedProvider())),
        { prefix, stalledInterval: 500 }
      );
      const [completed, result] = await once(restarted, 'completed', {
        signal: AbortSignal.timeout(20000)
      });
      expect(completed.id).toBe(id);
      expect(completed.stalledCounter).toBe(1);
      expect(result).toMatchObject({ status: 'indexed', chunks: 1 });
      expect(await worker.process(tenantA, user, id)).toMatchObject({ status: 'already_indexed' });
      expect(await snapshot(id)).toMatchObject({
        status: 'indexed',
        progress: 100,
        chunks: 1,
        usable: 1,
        receipts: 1
      });
      expect(await snapshot(other, tenantB)).toMatchObject({
        status: 'queued',
        chunks: 0,
        usable: 0,
        receipts: 0
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit;
      await restarted?.close();
      await queue.close();
      await connection.quit();
    }
  }, 50000);

  it.each(['chunking', 'embedding'])(
    'recovers an abandoned %s state with one usable index',
    async (state) => {
      const id = await createDocument(tenantA, botA, 'Recovery stages handbook.');
      await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
        c.query('UPDATE documents SET status=$1 WHERE id=$2', [state, id])
      );
      await worker.process(tenantA, user, id);
      expect(await snapshot(id)).toMatchObject({
        status: 'indexed',
        usable: 1,
        chunks: 1,
        receipts: 1
      });
    }
  );

  it('waits for the healthy owner and skips duplicate work after its commit', async () => {
    const id = await createDocument(tenantA, botA, 'Concurrent delivery handbook.');
    let resume!: () => void, started!: () => void;
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const provider = new FixedProvider();
    const embed = vi.spyOn(provider, 'embed').mockImplementation(async ({ text }) => {
      started();
      await release;
      return { vectors: text.map(() => [0.1, 0.2, 0.3]), inputTokens: 1 };
    });
    const owner = new DocumentWorker(db, storage, new FixedResolver(provider));
    const first = owner.process(tenantA, user, id);
    await entered;
    const second = worker.process(tenantA, user, id);
    try {
      await vi.waitFor(
        async () => {
          const locks = await db.query(
            "SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype='advisory' AND NOT granted AND objsubid=1 AND (classid::bigint<<32 | objid::bigint)=" +
              documentLockKey,
            [tenantA, id]
          );
          expect(locks.rows[0]?.waiting).toBe(1);
        },
        { timeout: 5000 }
      );
      expect(await snapshot(id)).toMatchObject({ status: 'embedding', usable: 0 });
    } finally {
      resume();
      await Promise.all([first, second]);
    }
    expect(await second).toMatchObject({ status: 'already_indexed' });
    expect(embed).toHaveBeenCalledTimes(1);
    expect(await snapshot(id)).toMatchObject({
      status: 'indexed',
      usable: 1,
      chunks: 1,
      receipts: 1
    });
  });

  it('persists terminal stall exhaustion as a retryable document failure', async () => {
    const id = await createDocument(tenantA, botA, 'Crash limit handbook.');
    await expect(worker.process(tenantA, user, id, false, true)).rejects.toThrow(
      'stalled job limit'
    );
    expect(await snapshot(id)).toMatchObject({ status: 'failed', chunks: 0, receipts: 0 });
    await worker.process(tenantA, user, id);
    expect(await snapshot(id)).toMatchObject({ status: 'indexed', usable: 1 });
  });
  it('indexes text, is idempotent, re-indexes safely, and returns cited RAG sources', async () => {
    const isolatedBot = crypto.randomUUID();
    await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
      c.query(
        "INSERT INTO chatbots (id,tenant_id,name,is_active) VALUES ($1,app_tenant_id(),'Isolated Bot',true)",
        [isolatedBot]
      )
    );
    const documentId = await createDocument(
      tenantA,
      isolatedBot,
      'Tenant A handbook explains the gold plan.'
    );
    expect(await worker.process(tenantA, user, documentId)).toMatchObject({
      status: 'indexed',
      chunks: 1
    });
    expect(await worker.process(tenantA, user, documentId)).toMatchObject({
      status: 'already_indexed'
    });
    expect(await worker.process(tenantA, user, documentId, true)).toMatchObject({
      status: 'indexed',
      chunks: 1
    });
    const counts = await db.withTenantScope({ tenantId: tenantA, userId: user }, async (c) => ({
      chunks: await c.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM document_chunks WHERE document_id=$1',
        [documentId]
      ),
      vectors: await c.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM embeddings e JOIN document_chunks c ON c.id=e.chunk_id WHERE c.document_id=$1',
        [documentId]
      )
    }));
    expect(counts.chunks.rows[0]?.count).toBe('1');
    expect(counts.vectors.rows[0]?.count).toBe('1');
    const response = await new RagService(db, new FixedResolver(new FixedProvider())).answer({
      tenantId: tenantA,
      userId: user,
      chatbotId: isolatedBot,
      question: 'What does the handbook explain?'
    });
    expect(response).toMatchObject({ status: 'answered', answer: 'Grounded answer' });
    if (response.status === 'answered')
      expect(response.sources).toContainEqual(
        expect.objectContaining({ documentId, filename: 'guide.txt' })
      );
  });

  it('cites only compatible passages from the selected knowledge base and declines mismatched indexes', async () => {
    const bot = crypto.randomUUID(),
      second = crypto.randomUUID(),
      scope = { tenantId: tenantA, userId: user };
    await db.withTenantScope(scope, (c) =>
      c.query(
        "INSERT INTO chatbots(id,tenant_id,name,is_active) VALUES ($1,app_tenant_id(),'Field guide',true),($2,app_tenant_id(),'Other guide',true)",
        [bot, second]
      )
    );
    const guide = 'The emergency assembly point is Cedar Gate.';
    const source = await createDocument(tenantA, bot, guide);
    const distractor = await createDocument(tenantA, second, 'The other site uses Juniper Gate.');
    await worker.process(tenantA, user, source);
    await worker.process(tenantA, user, distractor);
    const answer = vi.fn(async (input: { context: { text: string }[] }) => {
      expect(input.context.map((c) => c.text)).toEqual([guide]);
      return { text: guide, inputTokens: 10, outputTokens: 8 };
    });
    const runtime: ProviderRuntime = {
      embed: async () => ({ vectors: [[0.1, 0.2, 0.3]], inputTokens: 1 }),
      answer
    };
    const ask = () =>
      new RagService(db, new FixedResolver(runtime)).answer({
        ...scope,
        chatbotId: bot,
        question: 'Where should we assemble?'
      });
    const result = await ask();
    expect(result.status).toBe('answered');
    expect(result.sources.map((c) => c.documentId)).toEqual([source]);
    const chunk = await db.withTenantScope(scope, (c) =>
      c.query(
        'SELECT id,content FROM document_chunks WHERE document_id=$1 AND tenant_id=app_tenant_id()',
        [source]
      )
    );
    expect(result.sources[0]?.chunkId).toBe(chunk.rows[0]!.id);
    expect(chunk.rows[0]!.content).toBe(guide);
    const mismatch = async (set: string) => {
      await db.withTenantScope(scope, (c) =>
        c.query(
          'UPDATE embeddings SET ' + set + ' WHERE tenant_id=app_tenant_id() AND chunk_id=$1',
          [chunk.rows[0]!.id]
        )
      );
      expect(await ask()).toEqual({ status: 'no_context', answer: null, sources: [] });
    };
    try {
      await mismatch("model='different-model'");
      await mismatch("model='embed-model',provider='different-provider'");
      await mismatch("provider='openai',dimensions=2,embedding='[1,0]'::vector");
      expect(answer).toHaveBeenCalledTimes(1);
    } finally {
      await db.withTenantScope(scope, (c) =>
        c.query('DELETE FROM embeddings WHERE tenant_id=app_tenant_id() AND chunk_id=$1', [
          chunk.rows[0]!.id
        ])
      );
    }
  }, 30000);
  it('returns no context or citations when every indexed chunk has negative cosine similarity', async () => {
    const chatbotId = crypto.randomUUID();
    await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
      c.query(
        "INSERT INTO chatbots(id,tenant_id,name,is_active) VALUES ($1,app_tenant_id(),'Acceptance relevance',true)",
        [chatbotId]
      )
    );
    const documentId = await createDocument(
      tenantA,
      chatbotId,
      'The acceptance handbook concerns gardening.'
    );
    await worker.process(tenantA, user, documentId);
    const provider: ProviderRuntime = {
      embed: async () => ({ vectors: [[-0.1, -0.2, -0.3]], inputTokens: 1 }),
      answer: async () => {
        throw new Error('Irrelevant chunks were sent to chat');
      }
    };
    const result = await new RagService(db, new FixedResolver(provider)).answer({
      tenantId: tenantA,
      userId: user,
      chatbotId,
      question: 'Unrelated acceptance question'
    });
    expect(result).toEqual({ status: 'no_context', answer: null, sources: [] });
  });

  it('uses only enabled, unexpired memories for the current tenant and separates memory references from document citations', async () => {
    const chatbotId = crypto.randomUUID();
    const memoryIds: string[] = [];
    await db.withTenantScope({ tenantId: tenantA, userId: user }, async (c) => {
      await c.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role,status) VALUES(app_tenant_id(),app_user_id(),'client_owner','active') ON CONFLICT(tenant_id,user_id) DO UPDATE SET status='active'"
      );
      await c.query(
        "INSERT INTO chatbots(id,tenant_id,name,is_active,workspace_memory_enabled,personal_memory_enabled) VALUES($1,app_tenant_id(),'Memory RAG acceptance',true,true,true)",
        [chatbotId]
      );
      for (const [scope, ownerId, title, content] of [
        ['workspace', null, 'Renewal date', 'The business renewal date is 17 May.'],
        [
          'user',
          user,
          'Business renewal date response preference',
          'The owner prefers concise answers about the business renewal date.'
        ]
      ] as const) {
        const row = await c.query<{ id: string }>(
          "INSERT INTO agent_memories(tenant_id,memory_scope,owner_user_id,chatbot_id,title,content,expires_at,consented_by,created_by) VALUES(app_tenant_id(),$1,$2,$3,$4,$5,now()+interval '30 days',app_user_id(),app_user_id()) RETURNING id",
          [scope, ownerId, chatbotId, title, content]
        );
        memoryIds.push(row.rows[0]!.id);
      }
    });
    const sent: { source: string; text: string }[][] = [];
    const provider: ProviderRuntime = {
      embed: async () => ({ vectors: [[0.1, 0.2, 0.3]], inputTokens: 1 }),
      answer: async (input) => {
        sent.push(input.context);
        return { text: 'The renewal is 17 May.', inputTokens: 3, outputTokens: 2 };
      }
    };
    try {
      const result = await new RagService(db, new FixedResolver(provider)).answer({
        tenantId: tenantA,
        userId: user,
        chatbotId,
        question: 'When is the business renewal date?'
      });
      expect(result.status).toBe('answered');
      if (result.status !== 'answered') throw new Error('Memory context was not used');
      expect(result.memorySources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ title: 'Renewal date', scope: 'workspace' }),
          expect.objectContaining({
            title: 'Business renewal date response preference',
            scope: 'user'
          })
        ])
      );
      expect(sent[0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: 'Memory: Renewal date',
            text: 'The business renewal date is 17 May.'
          }),
          expect.objectContaining({
            source: 'Memory: Business renewal date response preference',
            text: 'The owner prefers concise answers about the business renewal date.'
          })
        ])
      );
      expect(result.sources).toEqual([]);
      const otherUser = '56565656-5656-4565-8565-565656565656';
      const otherUserResult = await new RagService(db, new FixedResolver(provider)).answer({
        tenantId: tenantA,
        userId: otherUser,
        chatbotId,
        question: 'When is the business renewal date?'
      });
      expect(otherUserResult.status).toBe('answered');
      if (otherUserResult.status !== 'answered')
        throw new Error('Workspace memory was unavailable');
      expect(otherUserResult.memorySources).toEqual([
        expect.objectContaining({ title: 'Renewal date', scope: 'workspace' })
      ]);
      await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
        c.query(
          "UPDATE agent_memories SET created_at=now()-interval '31 days',expires_at=now()-interval '1 minute' WHERE id=ANY($1::uuid[])",
          [memoryIds]
        )
      );
      expect(
        await new RagService(db, new FixedResolver(provider)).answer({
          tenantId: tenantA,
          userId: user,
          chatbotId,
          question: 'When is the business renewal date?'
        })
      ).toEqual({ status: 'no_context', answer: null, sources: [] });
      const invisible = await db.withTenantScope({ tenantId: tenantB, userId: user }, (c) =>
        c.query('SELECT id FROM agent_memories WHERE id=ANY($1::uuid[])', [memoryIds])
      );
      expect(invisible.rows).toEqual([]);
    } finally {
      await db.withTenantScope({ tenantId: tenantA, userId: user }, async (c) => {
        await c.query('DELETE FROM agent_memories WHERE id=ANY($1::uuid[])', [memoryIds]);
        await c.query(
          "DELETE FROM audit_logs WHERE target_type='agent_memory' AND target_id=ANY($1::uuid[])",
          [memoryIds]
        );
        await c.query('DELETE FROM chatbots WHERE id=$1 AND tenant_id=app_tenant_id()', [
          chatbotId
        ]);
      });
    }
  });

  it('retrieves memories semantically and only extracts stable personal facts after per-request consent', async () => {
    const chatbotId = crypto.randomUUID();
    const responseFacts = [
      { title: 'Response format', content: 'I prefer replies in concise bullet format.' }
    ];
    let extractionCalls = 0;
    const provider: ProviderRuntime = {
      embed: async ({ text }) => ({
        vectors: text.map(() => [0.1, 0.2, 0.3]),
        inputTokens: text.length
      }),
      answer: async (input) => {
        if (input.question.startsWith('Extract stable facts')) {
          extractionCalls++;
          return {
            text: JSON.stringify({ facts: responseFacts }),
            inputTokens: 4,
            outputTokens: 12
          };
        }
        return { text: 'Fixture grounded response.', inputTokens: 5, outputTokens: 4 };
      }
    };
    const rag = new RagService(db, new FixedResolver(provider));
    await db.withTenantScope({ tenantId: tenantA, userId: user }, async (c) => {
      await c.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role,status) VALUES(app_tenant_id(),app_user_id(),'client_owner','active') ON CONFLICT(tenant_id,user_id) DO UPDATE SET role='client_owner',status='active'"
      );
      await c.query(
        "INSERT INTO chatbots(id,tenant_id,name,is_active,personal_memory_enabled,auto_memory_capture_enabled) VALUES($1,app_tenant_id(),'Memory extraction test',true,true,true)",
        [chatbotId]
      );
    });
    try {
      const question = 'When drafting project updates, I prefer replies in concise bullet format.';
      const noConsent = await rag.answer({
        tenantId: tenantA,
        userId: user,
        chatbotId,
        question,
        capturePersonalMemory: false
      });
      expect(noConsent.status).toBe('no_context');
      expect(extractionCalls).toBe(0);
      const captured = await rag.answer({
        tenantId: tenantA,
        userId: user,
        chatbotId,
        question,
        capturePersonalMemory: true
      });
      expect(captured.status).toBe('no_context');
      expect(extractionCalls).toBe(1);
      const personal = await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
        c.query<{ id: string; origin: string; embedding_dimensions: number; content: string }>(
          'SELECT id,origin,embedding_dimensions,content FROM agent_memories WHERE tenant_id=app_tenant_id() AND owner_user_id=app_user_id() AND chatbot_id=$1',
          [chatbotId]
        )
      );
      expect(personal.rows).toMatchObject([
        {
          origin: 'automatic',
          embedding_dimensions: 3,
          content: 'I prefer replies in concise bullet format.'
        }
      ]);
      const id = personal.rows[0]!.id;
      responseFacts.splice(0, responseFacts.length, {
        title: 'Response format',
        content: 'I prefer detailed paragraph format for project updates.'
      });
      await rag.answer({
        tenantId: tenantA,
        userId: user,
        chatbotId,
        question: 'For project updates I prefer detailed paragraph format.',
        capturePersonalMemory: true
      });
      const afterConflict = await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
        c.query<{ content: string }>(
          "SELECT content FROM agent_memories WHERE tenant_id=app_tenant_id() AND owner_user_id=app_user_id() AND chatbot_id=$1 AND title='Response format'",
          [chatbotId]
        )
      );
      expect(afterConflict.rows).toEqual([
        { content: 'I prefer replies in concise bullet format.' }
      ]);
      const semantic = await rag.answer({
        tenantId: tenantA,
        userId: user,
        chatbotId,
        question: 'How should the information be arranged?'
      });
      expect(semantic.status).toBe('answered');
      if (semantic.status === 'answered')
        expect(semantic.memorySources).toEqual([
          expect.objectContaining({ id, title: 'Response format', scope: 'user' })
        ]);
      await rag.answer({
        tenantId: tenantA,
        userId: user,
        chatbotId,
        question,
        capturePersonalMemory: true
      });
      const deduplicated = await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
        c.query('SELECT id FROM agent_memories WHERE tenant_id=app_tenant_id() AND chatbot_id=$1', [
          chatbotId
        ])
      );
      expect(deduplicated.rows).toHaveLength(1);
      const otherUser = '56565656-5656-4565-8565-565656565656';
      const isolated = await rag.answer({
        tenantId: tenantA,
        userId: otherUser,
        chatbotId,
        question: 'How should the information be arranged?'
      });
      expect(isolated).toEqual({ status: 'no_context', answer: null, sources: [] });
    } finally {
      await db.withTenantScope({ tenantId: tenantA, userId: user }, async (c) => {
        await c.query(
          "DELETE FROM audit_logs WHERE target_type='agent_memory' AND target_id IN (SELECT id FROM agent_memories WHERE chatbot_id=$1)",
          [chatbotId]
        );
        await c.query(
          'DELETE FROM agent_memories WHERE chatbot_id=$1 AND tenant_id=app_tenant_id()',
          [chatbotId]
        );
        await c.query('DELETE FROM chatbots WHERE id=$1 AND tenant_id=app_tenant_id()', [
          chatbotId
        ]);
      });
    }
  });

  it('does not process or retrieve another tenant document', async () => {
    const documentId = await createDocument(tenantB, botB, 'Tenant B confidential handbook.');
    await expect(worker.process(tenantA, user, documentId)).rejects.toThrow('Document not found');
    const document = await db.withTenantScope({ tenantId: tenantB, userId: user }, (c) =>
      c.query<{ status: string }>('SELECT status FROM documents WHERE id=$1', [documentId])
    );
    expect(document.rows[0]?.status).toBe('queued');
    await expect(
      new RagService(db, new FixedResolver(new FixedProvider())).answer({
        tenantId: tenantA,
        userId: user,
        chatbotId: botB,
        question: 'Read tenant B'
      })
    ).rejects.toMatchObject({ code: 'CHATBOT_UNAVAILABLE' });
  });

  it('resumes replacement cleanup after index commit without paying for another embedding', async () => {
    const prior = await createDocument(tenantA, botA, 'Prior version.');
    const replacement = await createDocument(tenantA, botA, 'Updated version.');
    await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
      c.query('UPDATE documents SET replaces_document_id=$1 WHERE id=$2', [prior, replacement])
    );
    const remove = vi
      .spyOn(storage, 'remove')
      .mockRejectedValueOnce(new Error('Cleanup interrupted'));
    try {
      await expect(worker.process(tenantA, user, replacement)).rejects.toThrow(
        'Cleanup interrupted'
      );
      expect(await snapshot(prior)).toMatchObject({ status: 'deleting' });
      expect(await snapshot(replacement)).toMatchObject({
        status: 'indexed',
        usable: 1,
        receipts: 1
      });
      expect(await worker.process(tenantA, user, replacement)).toMatchObject({
        status: 'already_indexed'
      });
      expect(await snapshot(prior)).toBeUndefined();
      expect(await snapshot(replacement)).toMatchObject({
        status: 'indexed',
        usable: 1,
        receipts: 1
      });
    } finally {
      remove.mockRestore();
    }
  });
  it('persists failures for recoverable retries', async () => {
    const documentId = await createDocument(tenantA, botA, 'This provider will fail.');
    const failingWorker = new DocumentWorker(
      db,
      storage,
      new FixedResolver(new FixedProvider(true))
    );
    await expect(failingWorker.process(tenantA, user, documentId)).rejects.toThrow(
      'Provider unavailable'
    );
    const failed = await db.withTenantScope({ tenantId: tenantA, userId: user }, (c) =>
      c.query<{ status: string; retry_count: number; error_code: string }>(
        'SELECT status,retry_count,error_code FROM documents WHERE id=$1',
        [documentId]
      )
    );
    expect(failed.rows[0]).toMatchObject({
      status: 'failed',
      retry_count: 1,
      error_code: 'PROCESSING_FAILED'
    });
    expect(await worker.process(tenantA, user, documentId)).toMatchObject({ status: 'indexed' });
  });
});
