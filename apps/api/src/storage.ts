import type { PrivateObjectStorage } from '@rag/rag';
import type { ApiConfig } from './config.js';
import { LocalPrivateStorage } from './local-storage.js';
import { S3PrivateStorage } from './s3-storage.js';

/** Selects one private store for both HTTP upload/delete paths and the worker. */
export function createPrivateStorage(config: ApiConfig): PrivateObjectStorage {
  if (config.STORAGE_DRIVER === 'local') return new LocalPrivateStorage(config.LOCAL_STORAGE_PATH);
  return new S3PrivateStorage(config.S3_BUCKET!, {
    region: config.S3_REGION!,
    accessKeyId: config.S3_ACCESS_KEY_ID!,
    secretAccessKey: config.S3_SECRET_ACCESS_KEY!,
    ...(config.S3_ENDPOINT ? { endpoint: config.S3_ENDPOINT } : {}),
    ...(config.S3_FORCE_PATH_STYLE === undefined
      ? {}
      : { forcePathStyle: config.S3_FORCE_PATH_STYLE === 'true' })
  });
}
