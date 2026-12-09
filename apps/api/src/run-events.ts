import { createDatabase } from '@rag/database';
import { assertRuntimeRole } from './release-check.js';
import { deliverOne } from './event-delivery.js';
import { forActiveTenants } from './workflow-runtime.js';
import { loadConfig } from './config.js';
const config = loadConfig();
const db = createDatabase(config.DATABASE_URL);
try {
  await assertRuntimeRole(db);
  await forActiveTenants(db, (id) => deliverOne(db, id));
} finally {
  await db.close();
}
