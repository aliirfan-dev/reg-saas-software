import { Queue, Worker, type WorkerOptions } from 'bullmq';
import { heartbeat, loadOperations, logEvent, workerCount } from './operations.js';
import { Redis } from 'ioredis';
import type { DocumentWorker } from './document-worker.js';

export type DocumentJob = {
  tenantId: string;
  userId: string;
  documentId: string;
  schedulingId?: string;
};

export interface DocumentQueue {
  enqueue(job: DocumentJob): Promise<{ id: string }>;
  close(): Promise<void>;
}

const queueName = 'document-processing';

export class BullDocumentQueue implements DocumentQueue {
  private readonly connection: Redis;
  private readonly queue: Queue<DocumentJob>;

  constructor(url: string, prefix = 'bull') {
    this.connection = new Redis(url, { maxRetriesPerRequest: 1, commandTimeout: 5000 });
    this.connection.on('error', (error) => logEvent('warn', 'queue.error', { error }));
    this.queue = new Queue<DocumentJob>(queueName, { connection: this.connection, prefix });
    this.queue.on('error', (error) => logEvent('warn', 'queue.error', { error }));
  }

  async ping() {
    if (this.connection.status !== 'ready') throw new Error('Queue unavailable');
    return this.connection.ping();
  }
  async metrics(threshold: number) {
    await this.ping();
    const [workers, jobs, failures, waiting] = await Promise.all([
      workerCount(this.connection, this.queue.toKey('worker-heartbeats')),
      this.queue.getWaiting(0, 0),
      this.queue.getMetrics('failed', 0, 0),
      this.queue.getWaitingCount()
    ]);
    const oldestWaitingMs = jobs.length ? Math.max(0, Date.now() - jobs[0]!.timestamp) : 0;
    return {
      workers,
      waiting,
      oldestWaitingMs,
      waitingOverThreshold: oldestWaitingMs >= threshold,
      failedJobsTotal: failures.meta.count
    };
  }
  async enqueue(input: DocumentJob): Promise<{ id: string }> {
    const job = await this.queue.add('process-document', input, {
      jobId: ['document', input.documentId, input.schedulingId].filter(Boolean).join('-'),
      attempts: 3,
      backoff: { type: 'exponential', delay: 1_000 },
      removeOnComplete: true,
      removeOnFail: true
    });
    return { id: job.id ?? input.documentId };
  }

  async close() {
    await this.queue.close();
    await this.connection.quit();
  }
}

export function startDocumentWorker(
  url: string,
  processor: Pick<DocumentWorker, 'process'>,
  options: Pick<WorkerOptions, 'prefix' | 'lockDuration' | 'stalledInterval'> = {},
  monitoring = loadOperations()
) {
  const connection = new Redis(url, { maxRetriesPerRequest: null });
  const worker = new Worker<DocumentJob>(
    queueName,
    async (job) => {
      // Re-index requests already persist queued before enqueue. An indexed row
      // on redelivery means the commit survived, even for a forced job.
      return processor.process(
        job.data.tenantId,
        job.data.userId,
        job.data.documentId,
        false,
        job.stalledCounter > 1
      );
    },
    // Let the processor persist failed under the document lock on the second stall.
    {
      ...options,
      connection,
      metrics: { maxDataPoints: 1440 },
      concurrency: 2,
      maxStalledCount: Number.MAX_SAFE_INTEGER
    }
  );
  connection.on('error', (error) => logEvent('warn', 'queue.error', { error }));
  worker.on('error', (error) => logEvent('error', 'worker.error', { error }));
  let blockingReady = () => false;
  void worker
    .waitUntilReady()
    .then((client) => {
      blockingReady = () => client.status === 'ready';
    })
    .catch((error) => logEvent('warn', 'worker.error', { error }));
  const stop = heartbeat(
    connection,
    worker.toKey('worker-heartbeats'),
    () => blockingReady() && worker.isRunning() && !worker.isPaused(),
    monitoring.WORKER_HEARTBEAT_MS,
    monitoring.WORKER_STALE_MS
  );
  let removal: Promise<void> | undefined;
  const stopHeartbeat = () =>
    (removal ??= stop().catch((error) => logEvent('warn', 'worker.heartbeat_error', { error })));
  worker.once('closing', () => void stopHeartbeat());
  worker.once('closed', () => void stopHeartbeat().finally(() => connection.disconnect()));
  return Object.assign(worker, { stopHeartbeat });
}
