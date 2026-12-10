import type { ScopedClient } from '@rag/database';
import { z } from 'zod';

const memoryInput = z.object({
  scope: z.enum(['workspace', 'user']),
  chatbotId: z.string().uuid().nullable().optional(),
  title: z.string().trim().min(1).max(160),
  content: z.string().trim().min(1).max(4000),
  expiresAt: z.string().datetime({ offset: true }),
  consent: z.literal(true)
});

export type MemoryActor = { userId: string; canManageWorkspace: boolean };

function validExpiry(value: string) {
  const expiration = Date.parse(value);
  const now = Date.now();
  return Number.isFinite(expiration) && expiration > now && expiration <= now + 365 * 86400000;
}

export async function listMemories(client: ScopedClient, actor: MemoryActor) {
  const result = await client.query(
    `SELECT id,memory_scope AS scope,owner_user_id,chatbot_id,title,content,expires_at,
            consented_by,consented_at,created_by,created_at,updated_at
       FROM agent_memories
      WHERE tenant_id=app_tenant_id()
        AND (memory_scope='user' AND owner_user_id=app_user_id()
             OR memory_scope='workspace' AND $1::boolean)
      ORDER BY expires_at,id LIMIT 201`,
    [actor.canManageWorkspace]
  );
  return result.rows;
}

export async function createMemory(client: ScopedClient, actor: MemoryActor, raw: unknown) {
  const parsed = memoryInput.safeParse(raw);
  if (!parsed.success || !validExpiry(parsed.data.expiresAt))
    return { error: 'INVALID_MEMORY' as const };
  const value = parsed.data;
  if (value.scope === 'workspace' && !actor.canManageWorkspace)
    return { error: 'FORBIDDEN' as const };
  const result = await client.query(
    `INSERT INTO agent_memories
       (tenant_id,memory_scope,owner_user_id,chatbot_id,title,content,expires_at,consented_by,created_by)
     SELECT app_tenant_id(),$1,$2,$3,$4,$5,$6,app_user_id(),app_user_id()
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
      value.expiresAt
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
  raw: unknown
) {
  const parsed = memoryInput.safeParse(raw);
  if (!parsed.success || !validExpiry(parsed.data.expiresAt))
    return { error: 'INVALID_MEMORY' as const };
  const value = parsed.data;
  if (value.scope === 'workspace' && !actor.canManageWorkspace)
    return { error: 'FORBIDDEN' as const };
  const result = await client.query(
    `UPDATE agent_memories m SET memory_scope=$1,owner_user_id=$2,chatbot_id=$3,title=$4,
       content=$5,expires_at=$6,consented_by=app_user_id(),consented_at=now(),updated_at=now()
     WHERE m.tenant_id=app_tenant_id() AND m.id=$7
       AND (m.memory_scope='user' AND m.owner_user_id=app_user_id()
            OR m.memory_scope='workspace' AND $8::boolean)
       AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM chatbots b WHERE b.id=$3 AND b.tenant_id=app_tenant_id()))
     RETURNING m.id,m.memory_scope AS scope,m.owner_user_id,m.chatbot_id,m.title,m.content,m.expires_at,
       m.consented_by,m.consented_at,m.created_by,m.created_at,m.updated_at`,
    [
      value.scope,
      value.scope === 'user' ? actor.userId : null,
      value.chatbotId ?? null,
      value.title,
      value.content,
      value.expiresAt,
      id,
      actor.canManageWorkspace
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
