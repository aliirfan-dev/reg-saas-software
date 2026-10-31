import type { Database } from '@rag/database';
import {
  chunkText,
  extractorFor,
  OfficeExtractor,
  PdfExtractor,
  PlainTextExtractor,
  type PrivateObjectStorage
} from '@rag/rag';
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
        for (let i = 0; i < chunks.length; i++)
          await c.query(
            'INSERT INTO document_chunks (tenant_id,document_id,chunk_index,content) VALUES (app_tenant_id(),$1,$2,$3)',
            [d.id, i, chunks[i]]
          );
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
