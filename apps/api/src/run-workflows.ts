import { createDatabase } from '@rag/database';
import { assertRuntimeRole } from './release-check.js';
import { RagService } from './rag-service.js';
import { tickWorkflows } from './workflow-runtime.js';
import { loadConfig } from './config.js';
const config = loadConfig();
const db = createDatabase(config.DATABASE_URL);
try {
  await assertRuntimeRole(db);
  await tickWorkflows(db, new RagService(db));
} finally {
  await db.close();
}
