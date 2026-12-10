import type { Database } from '@rag/database';

const systemUser = '00000000-0000-4000-8000-000000000000';

export async function cleanupExpiredMemories(db: Database, batchSize = 100) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000)
    throw new Error('Invalid memory cleanup batch size');
  const tenants = await db.query<{ id: string }>('SELECT id FROM tenants ORDER BY id');
  let deleted = 0;
  for (const { id: tenantId } of tenants.rows) {
    deleted += await cleanupTenantExpiredMemories(db, tenantId, batchSize);
  }
  return { deleted };
}

export async function cleanupTenantExpiredMemories(
  db: Database,
  tenantId: string,
  batchSize = 100
) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000)
    throw new Error('Invalid memory cleanup batch size');
  const members = await db.withTenantScope({ tenantId, userId: systemUser }, (c) =>
    c.query<{ user_id: string }>(
      'SELECT user_id FROM tenant_memberships WHERE tenant_id=app_tenant_id() ORDER BY user_id'
    )
  );
  const users = [systemUser, ...new Set(members.rows.map((row) => row.user_id))];
  let deleted = 0;
  for (const userId of users) {
    for (;;) {
      const count = await db.withTenantScope({ tenantId, userId }, async (c) => {
        await c.query(
          "SELECT pg_advisory_xact_lock(hashtextextended(app_tenant_id()::text || ':expired-memory-cleanup',0))"
        );
        const result = await c.query<{ id: string }>(
          `WITH doomed AS (
             SELECT id FROM agent_memories
              WHERE tenant_id=app_tenant_id() AND expires_at<=statement_timestamp()
                AND (memory_scope='workspace' OR owner_user_id=app_user_id())
              ORDER BY expires_at,id LIMIT $1 FOR UPDATE SKIP LOCKED
           ), removed AS (
             DELETE FROM agent_memories m USING doomed d
              WHERE m.tenant_id=app_tenant_id() AND m.id=d.id
              RETURNING m.id,m.chatbot_id,m.memory_scope
           ), audited AS (
             INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id,metadata)
             SELECT app_tenant_id(),NULL,'memory.expired','agent_memory',id,
                    jsonb_build_object('scope',memory_scope,'chatbot_id',chatbot_id)
               FROM removed RETURNING target_id
           ) SELECT target_id AS id FROM audited`,
          [batchSize]
        );
        return result.rows.length;
      });
      deleted += count;
      if (count < batchSize) break;
    }
  }
  return deleted;
}
