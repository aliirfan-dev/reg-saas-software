import { createDatabase } from '@rag/database';
import { assertRuntimeRole } from './release-check.js';
import { RagService } from './rag-service.js';
import { tickWorkflows } from './workflow-runtime.js';
import { loadConfig } from './config.js';
try {
  const config = loadConfig();
  const db = createDatabase(config.DATABASE_URL);
  try {
    await assertRuntimeRole(db);
    const result = await tickWorkflows(db, new RagService(db));
    console.log(JSON.stringify({ event: 'workflows.tick', ...result }));
    if (result.failed) process.exitCode = 1;
  } finally {
    await db.close();
  }
} catch {
  console.error(JSON.stringify({ event: 'workflows.tick_failed' }));
  process.exitCode = 1;
}
