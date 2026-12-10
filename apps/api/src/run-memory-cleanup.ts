import { createDatabase } from '@rag/database';
import { assertRuntimeRole } from './release-check.js';
import { cleanupExpiredMemories, cleanupTenantExpiredMemories } from './memory-cleanup.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const db = createDatabase(process.env.DATABASE_URL);
try {
  await assertRuntimeRole(db);
  const tenantId = process.env.MEMORY_CLEANUP_TENANT_ID;
  if (
    tenantId &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tenantId)
  )
    throw new Error('Invalid memory cleanup tenant identifier');
  const result = tenantId
    ? { deleted: await cleanupTenantExpiredMemories(db, tenantId) }
    : await cleanupExpiredMemories(db);
  console.log(JSON.stringify({ event: 'memory.expiry_cleanup', ...result }));
} catch {
  console.error(
    'Memory expiry cleanup failed; retry after checking database health and runtime privileges.'
  );
  process.exitCode = 1;
} finally {
  await db.close();
}
