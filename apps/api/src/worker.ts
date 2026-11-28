import { assertRuntimeRole } from './release-check.js';
import { createDatabase } from '@rag/database';
import { logEvent } from './operations.js';
import { loadConfig } from './config.js';
import { startDocumentWorker } from './document-queue.js';
import { DocumentWorker } from './document-worker.js';
import { createPrivateStorage } from './storage.js';

const config = loadConfig();
if (!config.QUEUE_URL) throw new Error('QUEUE_URL is required to run the document worker');

const database = createDatabase(config.DATABASE_URL, {}, (error) =>
  logEvent('error', 'database.error', { error })
);
if (config.NODE_ENV === 'production') await assertRuntimeRole(database);
const worker = startDocumentWorker(
  config.QUEUE_URL,
  new DocumentWorker(database, createPrivateStorage(config))
);

let draining = false;
async function shutdown() {
  if (draining) return;
  draining = true;
  try {
    await Promise.all([worker.stopHeartbeat(), worker.close()]);
    await database.close();
    process.exitCode = 0;
  } catch (error) {
    logEvent('error', 'worker.error', { error });
    process.exitCode = 1;
  }
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void shutdown());
