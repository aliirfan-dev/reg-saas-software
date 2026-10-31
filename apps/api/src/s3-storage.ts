import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client
} from '@aws-sdk/client-s3';
import type { PrivateObjectStorage, StoredDocument } from '@rag/rag';
export class S3PrivateStorage implements PrivateObjectStorage {
  private readonly client: S3Client;
  constructor(
    private readonly bucket: string,
    config: {
      endpoint?: string;
      region: string;
      accessKeyId: string;
      secretAccessKey: string;
      forcePathStyle?: boolean;
    }
  ) {
    const clientConfig = {
      region: config.region,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
      ...(config.forcePathStyle === undefined ? {} : { forcePathStyle: config.forcePathStyle })
    };
    this.client = new S3Client(clientConfig);
  }
  private key(tenantId: string, documentId: string) {
    return `tenants/${tenantId}/documents/${documentId}`;
  }
  async put(input: {
    tenantId: string;
    documentId: string;
    contentType: string;
    bytes: Uint8Array;
  }): Promise<StoredDocument> {
    const key = this.key(input.tenantId, input.documentId);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: input.bytes,
        ContentType: input.contentType,
        ACL: 'private'
      })
    );
    return { key, size: input.bytes.byteLength, contentType: input.contentType };
  }
  async get(key: string): Promise<Uint8Array> {
    const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!r.Body) throw new Error('Private object not found');
    const chunks: Uint8Array[] = [];
    for await (const part of r.Body as AsyncIterable<Uint8Array>) chunks.push(part);
    const length = chunks.reduce((n, x) => n + x.length, 0),
      out = new Uint8Array(length);
    let at = 0;
    for (const x of chunks) {
      out.set(x, at);
      at += x.length;
    }
    return out;
  }
  async remove(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}
