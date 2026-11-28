import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { PrivateObjectStorage, StoredDocument } from '@rag/rag';

export class LocalPrivateStorage implements PrivateObjectStorage {
  constructor(
    private readonly root = resolve(process.env.LOCAL_STORAGE_PATH ?? '.local-private-storage')
  ) {}
  keyFor(tenantId: string, documentId: string) {
    return tenantId + '/' + documentId;
  }
  async put(input: {
    tenantId: string;
    documentId: string;
    contentType: string;
    bytes: Uint8Array;
  }): Promise<StoredDocument> {
    const key = this.keyFor(input.tenantId, input.documentId);
    const path = join(this.root, ...key.split('/'));
    await mkdir(resolve(path, '..'), { recursive: true });
    await writeFile(path, input.bytes);
    return { key, size: input.bytes.byteLength, contentType: input.contentType };
  }
  get(key: string): Promise<Uint8Array> {
    return readFile(join(this.root, ...key.split('/')));
  }
  remove(key: string): Promise<void> {
    return rm(join(this.root, ...key.split('/')), { force: true });
  }
}
