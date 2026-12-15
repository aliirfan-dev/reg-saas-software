import { createDatabase } from '@rag/database';
import { assertRuntimeRole } from './release-check.js';
import { deliverOne } from './event-delivery.js';
import { forActiveTenants } from './workflow-runtime.js';
import { loadConfig } from './config.js';
try {
  const config = loadConfig();
  const db = createDatabase(config.DATABASE_URL);
  try {
    await assertRuntimeRole(db);
    const result = await forActiveTenants(db, (id) => deliverOne(db, id));
    console.log(JSON.stringify({ event: 'events.tick', ...result }));
    if (result.failed) process.exitCode = 1;
  } finally {
    await db.close();
  }
} catch {
  console.error(JSON.stringify({ event: 'events.tick_failed' }));
  process.exitCode = 1;
}
