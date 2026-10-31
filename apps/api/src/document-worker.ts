import type { Database } from '@rag/database';
import {
  chunkText,
  extractorFor,
  OfficeExtractor,
  PdfExtractor,
  PlainTextExtractor,
  type PrivateObjectStorage
} from '@rag/rag';
import { CompatibleProvider } from '@rag/rag';
import { decryptCredential } from '@rag/security';
export class DocumentWorker {
  constructor(
    private readonly db: Database,
    private readonly storage: PrivateObjectStorage
  ) {}
  async process(tenantId: string, userId: string, documentId: string) {
    return this.db.withTenantScope({ tenantId, userId }, async (c) => {
      const doc = await c.query<{ id: string; storage_key: string; mime_type: string }>(
        'SELECT id,storage_key,mime_type FROM documents WHERE id=$1 AND tenant_id=app_tenant_id() AND deleted_at IS NULL',
        [documentId]
      );
      const d = doc.rows[0];
      if (!d) throw new Error('Document not found');
      try {
        await c.query(
          "UPDATE documents SET status='extracting',progress=20,error_message=NULL WHERE id=$1",
          [d.id]
        );
        const pages = await extractorFor(d.mime_type, [
          new PlainTextExtractor(),
          new PdfExtractor(),
          new OfficeExtractor()
        ]).extract(await this.storage.get(d.storage_key));
        const chunks = chunkText(pages.map((p) => p.text).join('\n'));
        if (!chunks.length) throw new Error('No extractable text found');
        await c.query("UPDATE documents SET status='chunking',progress=60 WHERE id=$1", [d.id]);
        await c.query('DELETE FROM document_chunks WHERE document_id=$1', [d.id]);
        const credential = await c.query<{
          provider: string;
          model: string;
          encrypted_secret: Buffer;
        }>(
          "SELECT provider,model,encrypted_secret FROM provider_credentials WHERE kind='embedding' AND tenant_id=app_tenant_id() AND replaced_at IS NULL ORDER BY created_at DESC LIMIT 1"
        );
        const config = credential.rows[0];
        if (!config) throw new Error('Embedding provider is not configured');
        await c.query("UPDATE documents SET status='embedding',progress=80 WHERE id=$1", [d.id]);
        const vectors = await new CompatibleProvider(
          config.provider === 'nvidia' ? 'https://integrate.api.nvidia.com/v1' : undefined
        ).embed({
          model: config.model,
          credential: decryptCredential(config.encrypted_secret),
          text: chunks
        });
        for (let i = 0; i < chunks.length; i++) {
          const inserted = await c.query<{ id: string }>(
            'INSERT INTO document_chunks (tenant_id,document_id,chunk_index,content) VALUES (app_tenant_id(),$1,$2,$3)',
            [d.id, i, chunks[i]]
          );
          const vector = `[${vectors.vectors[i]!.join(',')}]`;
          await c.query(
            'INSERT INTO embeddings (tenant_id,chunk_id,provider,model,dimensions,embedding) VALUES (app_tenant_id(),$1,$2,$3,$4,$5::vector)',
            [
              inserted.rows[0]!.id,
              config.provider,
              config.model,
              vectors.vectors[i]!.length,
              vector
            ]
          );
        }
        await c.query(
          "UPDATE documents SET status='indexed',progress=100,updated_at=now() WHERE id=$1",
          [d.id]
        );
        return { chunks: chunks.length };
      } catch (error) {
        await c.query(
          "UPDATE documents SET status='failed',progress=0,retry_count=retry_count+1,error_message=$1 WHERE id=$2",
          [error instanceof Error ? error.message : 'Processing failed', d.id]
        );
        throw error;
      }
    });
  }
}
