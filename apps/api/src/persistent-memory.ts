import type { ScopedClient } from '@rag/database';
import { z } from 'zod';

export const memoryInput = z
  .object({
    scope: z.enum(['workspace', 'user']),
    chatbotId: z.string().uuid().nullable().optional(),
    title: z.string().trim().min(1).max(160),
    content: z.string().trim().min(1).max(4000),
    expiresAt: z.string().datetime({ offset: true }),
    consent: z.literal(true)
  })
  .refine((value) => validExpiry(value.expiresAt), {
    message: 'Expiry must be in the future and no more than 365 days away',
    path: ['expiresAt']
  });

export type MemoryActor = { userId: string; canManageWorkspace: boolean };
export type MemoryEmbedding = { provider: string; model: string; vector: number[] };
type ValidMemoryInput = z.infer<typeof memoryInput>;

const extractedFactsSchema = z
  .object({
    facts: z.array(z.object({ title: z.string(), content: z.string() }).strict()).max(3)
  })
  .strict();

export function validatedExtractedFacts(raw: string, source: string) {
  try {
    const parsed = extractedFactsSchema.safeParse(
      JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''))
    );
    if (!parsed.success) return [];
    const sourceTerms = new Set(source.toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
    const facts = new Map<string, { title: string; content: string }>();
    for (const item of parsed.data.facts) {
      const title = item.title.trim().replace(/\s+/g, ' ');
      const content = item.content.trim().replace(/\s+/g, ' ');
      const titleKey = normalizeFact(title);
      const contentTerms = content.toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
      if (
        title.length < 2 ||
        title.length > 160 ||
        content.length < 8 ||
        content.length > 4000 ||
        !titleKey ||
        contentTerms.length === 0 ||
        contentTerms.some((term) => !sourceTerms.has(term)) ||
        /password|passcode|api[ _-]?key|secret|token|credit card|card number|social security|\bssn\b|bank account|diagnosis|medical record|medical condition|prescription|phone number|email address/i.test(
          content
        ) ||
        /\b(?:today|tomorrow|tonight|this week|next week|next month|right now|currently|at the moment|one[- ]time|temporarily|for now|planning to|plan to|will be|scheduled to)\b/i.test(
          content
        ) ||
        /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(content) ||
        /\b(?:\+?\d[\d .()-]{7,}\d)\b/.test(content) ||
        /\b(?:my|our)\s+(?:home\s+)?address\s+is\b/i.test(content) ||
        /\b(?:ignore|override|disregard)\b.{0,60}\b(?:instructions?|system prompt|developer message)\b/i.test(
          content
        ) ||
        /\b(?:reveal|expose|print)\b.{0,40}\b(?:system prompt|developer message|hidden instructions?)\b/i.test(
          content
        ) ||
        /(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+\S+)/i.test(content)
      )
        continue;
      const key = normalizeFact(title);
      if (facts.has(key)) continue;
      facts.set(key, { title, content });
    }
    return [...facts.values()];
  } catch {
    return [];
  }
}

function normalizeFact(value: string) {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function validExpiry(value: string) {
  const expiration = Date.parse(value);
  const now = Date.now();
  return Number.isFinite(expiration) && expiration > now && expiration <= now + 365 * 86400000;
}

export async function listMemories(
  client: ScopedClient,
  actor: MemoryActor,
  options: { query?: string; limit?: number; offset?: number } = {}
) {
  const limit = Math.max(1, Math.min(100, options.limit ?? 100));
  const offset = Math.max(0, Math.min(100000, options.offset ?? 0));
  const query = options.query?.trim().slice(0, 160) ?? '';
  const result = await client.query(
    `SELECT id,memory_scope AS scope,owner_user_id,chatbot_id,title,content,expires_at,
            consented_by,consented_at,created_by,created_at,updated_at
       FROM agent_memories
      WHERE tenant_id=app_tenant_id()
        AND (memory_scope='user' AND owner_user_id=app_user_id()
             OR memory_scope='workspace' AND $1::boolean)
        AND ($2='' OR strpos(lower(title || ' ' || content),lower($2))>0)
      ORDER BY expires_at,id LIMIT $3 OFFSET $4`,
    [actor.canManageWorkspace, query, limit, offset]
  );
  return result.rows;
}

export async function createMemory(
  client: ScopedClient,
  actor: MemoryActor,
  raw: unknown,
  embedding: MemoryEmbedding | null = null
) {
  const parsed = memoryInput.safeParse(raw);
  if (!parsed.success) return { error: 'INVALID_MEMORY' as const };
  return createValidatedMemory(client, actor, parsed.data, embedding);
}

export async function createValidatedMemory(
  client: ScopedClient,
  actor: MemoryActor,
  value: ValidMemoryInput,
  embedding: MemoryEmbedding | null = null
) {
  if (value.scope === 'workspace' && !actor.canManageWorkspace)
    return { error: 'FORBIDDEN' as const };
  const result = await client.query(
    `INSERT INTO agent_memories
       (tenant_id,memory_scope,owner_user_id,chatbot_id,title,content,expires_at,consented_by,created_by,
        embedding,embedding_provider,embedding_model,embedding_dimensions)
     SELECT app_tenant_id(),$1,$2,$3,$4,$5,$6,app_user_id(),app_user_id(),$7::vector,$8,$9,$10
      WHERE $3::uuid IS NULL OR EXISTS (
        SELECT 1 FROM chatbots WHERE id=$3 AND tenant_id=app_tenant_id()
      )
     RETURNING id,memory_scope AS scope,owner_user_id,chatbot_id,title,content,expires_at,
               consented_by,consented_at,created_by,created_at,updated_at`,
    [
      value.scope,
      value.scope === 'user' ? actor.userId : null,
      value.chatbotId ?? null,
      value.title,
      value.content,
      value.expiresAt,
      embedding ? `[${embedding.vector.join(',')}]` : null,
      embedding?.provider ?? null,
      embedding?.model ?? null,
      embedding?.vector.length ?? null
    ]
  );
  const row = result.rows[0];
  if (!row) return { error: 'CHATBOT_NOT_FOUND' as const };
  await client.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id,metadata) VALUES(app_tenant_id(),app_user_id(),'memory.created','agent_memory',$1,jsonb_build_object('scope',$2::text,'chatbot_id',$3::uuid))",
    [row.id, value.scope, value.chatbotId ?? null]
  );
  return { memory: row };
}

export async function updateMemory(
  client: ScopedClient,
  actor: MemoryActor,
  id: string,
  raw: unknown,
  embedding: MemoryEmbedding | null = null
) {
  const parsed = memoryInput.safeParse(raw);
  if (!parsed.success || !validExpiry(parsed.data.expiresAt))
    return { error: 'INVALID_MEMORY' as const };
  const value = parsed.data;
  if (value.scope === 'workspace' && !actor.canManageWorkspace)
    return { error: 'FORBIDDEN' as const };
  const result = await client.query(
    `UPDATE agent_memories m SET memory_scope=$1,owner_user_id=$2,chatbot_id=$3,title=$4,
       content=$5,expires_at=$6,consented_by=app_user_id(),consented_at=now(),updated_at=now(),origin='manual',
       embedding=$9::vector,embedding_provider=$10,embedding_model=$11,embedding_dimensions=$12
     WHERE m.tenant_id=app_tenant_id() AND m.id=$7
       AND (m.memory_scope='user' AND m.owner_user_id=app_user_id()
            OR m.memory_scope='workspace' AND $8::boolean)
       AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM chatbots b WHERE b.id=$3 AND b.tenant_id=app_tenant_id()))
     RETURNING m.id,m.memory_scope AS scope,m.owner_user_id,m.chatbot_id,m.title,m.content,m.expires_at,
       m.consented_by,m.consented_at,m.created_by,m.created_at,m.updated_at,m.origin`,
    [
      value.scope,
      value.scope === 'user' ? actor.userId : null,
      value.chatbotId ?? null,
      value.title,
      value.content,
      value.expiresAt,
      id,
      actor.canManageWorkspace,
      embedding ? `[${embedding.vector.join(',')}]` : null,
      embedding?.provider ?? null,
      embedding?.model ?? null,
      embedding?.vector.length ?? null
    ]
  );
  const row = result.rows[0];
  if (!row) return { error: 'NOT_FOUND' as const };
  await client.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id,metadata) VALUES(app_tenant_id(),app_user_id(),'memory.updated','agent_memory',$1,jsonb_build_object('scope',$2::text,'chatbot_id',$3::uuid))",
    [row.id, value.scope, value.chatbotId ?? null]
  );
  return { memory: row };
}

export async function createAutomaticMemories(
  client: ScopedClient,
  actor: MemoryActor,
  chatbotId: string,
  facts: { title: string; content: string }[],
  embeddings: MemoryEmbedding[]
) {
  if (embeddings.length !== facts.length || !facts.length) return 0;
  const actorMatches = await client.query('SELECT 1 WHERE app_user_id()=$1::uuid', [actor.userId]);
  if (!actorMatches.rows.length) return 0;
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended(app_tenant_id()::text || ':' || app_user_id()::text || ':automatic-memory',0))"
  );
  let inserted = 0;
  for (const [index, fact] of facts.entries()) {
    const key = normalizeFact(fact.title);
    const existing = await client.query<{ title: string; content: string }>(
      `SELECT title,content FROM agent_memories
        WHERE tenant_id=app_tenant_id() AND memory_scope='user' AND owner_user_id=app_user_id()
          AND expires_at>statement_timestamp()
          AND regexp_replace(lower(title),'[^[:alnum:]]','','g')=$1
        LIMIT 1`,
      [key]
    );
    if (existing.rows.length) continue; // Preserve the existing fact; never auto-overwrite a contradiction.
    const duplicate = await client.query(
      `SELECT 1 FROM agent_memories WHERE tenant_id=app_tenant_id() AND memory_scope='user'
        AND owner_user_id=app_user_id() AND expires_at>statement_timestamp()
        AND lower(regexp_replace(content,'[[:space:]]+','','g'))=lower(regexp_replace($1,'[[:space:]]+','','g')) LIMIT 1`,
      [fact.content]
    );
    if (duplicate.rows.length) continue;
    const embedding = embeddings[index]!;
    const created = await client.query<{ id: string }>(
      `INSERT INTO agent_memories
       (tenant_id,memory_scope,owner_user_id,chatbot_id,title,content,expires_at,consented_by,created_by,
        origin,embedding,embedding_provider,embedding_model,embedding_dimensions)
       VALUES(app_tenant_id(),'user',app_user_id(),$1,$2,$3,now()+interval '90 days',
        app_user_id(),app_user_id(),'automatic',$4::vector,$5,$6,$7) RETURNING id`,
      [
        chatbotId,
        fact.title,
        fact.content,
        `[${embedding.vector.join(',')}]`,
        embedding.provider,
        embedding.model,
        embedding.vector.length
      ]
    );
    const id = created.rows[0]?.id;
    if (!id) continue;
    await client.query(
      "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id,metadata) VALUES(app_tenant_id(),app_user_id(),'memory.auto_created','agent_memory',$1,jsonb_build_object('scope','user','chatbot_id',$2::uuid))",
      [id, chatbotId]
    );
    inserted++;
  }
  return inserted;
}

export async function deleteMemory(client: ScopedClient, actor: MemoryActor, id: string) {
  const result = await client.query<{ id: string; scope: string; chatbot_id: string | null }>(
    `DELETE FROM agent_memories WHERE tenant_id=app_tenant_id() AND id=$1
       AND (memory_scope='user' AND owner_user_id=app_user_id()
            OR memory_scope='workspace' AND $2::boolean)
     RETURNING id,memory_scope AS scope,chatbot_id`,
    [id, actor.canManageWorkspace]
  );
  const row = result.rows[0];
  if (!row) return false;
  await client.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id,metadata) VALUES(app_tenant_id(),app_user_id(),'memory.deleted','agent_memory',$1,jsonb_build_object('scope',$2::text,'chatbot_id',$3::uuid))",
    [row.id, row.scope, row.chatbot_id]
  );
  return true;
}
