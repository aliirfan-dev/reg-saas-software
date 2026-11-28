// Subprocess used by the crash-recovery test. Pause after a real DB claim commits.
import { createDatabase } from '@rag/database';
import { DocumentWorker } from '../document-worker.js';
import { startDocumentWorker } from '../document-queue.js';
import { LocalPrivateStorage } from '../local-storage.js';

class PausedStorage extends LocalPrivateStorage {
  override async get(): Promise<Uint8Array> {
    process.send!('extracting');
    return new Promise(() => {});
  }
}
const db = createDatabase(process.env.DATABASE_URL!);
startDocumentWorker(process.env.QUEUE_URL!, new DocumentWorker(db, new PausedStorage()), {
  prefix: process.argv[2]!,
  lockDuration: 1000,
  stalledInterval: 500
});
