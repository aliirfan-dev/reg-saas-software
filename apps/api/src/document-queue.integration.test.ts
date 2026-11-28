import { afterEach, describe, expect, it, vi } from 'vitest';
import { BullDocumentQueue, startDocumentWorker } from './document-queue.js';

const queueUrl = process.env.QUEUE_URL;
const live = queueUrl ? describe : describe.skip;

live('BullMQ document queue', () => {
  let queue: BullDocumentQueue | undefined;
  let worker: ReturnType<typeof startDocumentWorker> | undefined;

  afterEach(async () => {
    await worker?.close();
    await queue?.close();
    worker = undefined;
    queue = undefined;
  });

  it('deduplicates an active document job and invokes the worker once', async () => {
    const process = vi.fn().mockResolvedValue({ status: 'indexed' });
    worker = startDocumentWorker(queueUrl!, { process });
    queue = new BullDocumentQueue(queueUrl!);
    const completed = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Queue job timed out')), 10_000);
      worker!.once('completed', () => {
        clearTimeout(timeout);
        resolve();
      });
      worker!.once('failed', (_job, error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
    const input = {
      tenantId: '61616161-6161-4616-8616-616161616161',
      userId: '62626262-6262-4626-8626-626262626262',
      documentId: crypto.randomUUID()
    };
    const [first, duplicate] = await Promise.all([queue.enqueue(input), queue.enqueue(input)]);
    expect(first.id).toBe(duplicate.id);
    await completed;
    expect(process).toHaveBeenCalledTimes(1);
    expect(process).toHaveBeenCalledWith(
      input.tenantId,
      input.userId,
      input.documentId,
      false,
      false
    );
  });
});
