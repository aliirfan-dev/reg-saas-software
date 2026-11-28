import { meteredProviderCall } from './token-budget.js';
import { UnrecoverableError } from 'bullmq';
import {
  documentLockKey,
  type Database,
  type DocumentTransaction,
  type TenantScope
} from '@rag/database';
import {
  chunkText,
  extractorFor,
  OfficeExtractor,
  PdfExtractor,
  PlainTextExtractor,
  type PrivateObjectStorage,
  type ProviderResolver
} from '@rag/rag';
import { ProviderRegistry, ProviderError } from '@rag/rag';
import { decryptCredential } from '@rag/security';

type DocumentRecord = {
  id: string;
  status: string;
  error_code: string | null;
  storage_key: string;
  mime_type: string;
  replaces_document_id: string | null;
};
type Credential = {
  provider: string;
  model: string;
  encrypted_secret: Buffer;
  configuration: unknown;
};

export type DocumentProcessingResult = {
  documentId: string;
  status: 'indexed' | 'already_indexed';
  chunks: number;
};

export class DocumentWorker {
  constructor(
    private readonly db: Database,
    private readonly storage: PrivateObjectStorage,
    private readonly providers: ProviderResolver = new ProviderRegistry()
  ) {}

  async process(
    tenantId: string,
    userId: string,
    documentId: string,
    force = false,
    stallsExhausted = false
  ): Promise<DocumentProcessingResult> {
    const scope = { tenantId, userId };
    return this.db.withDocumentLock(scope, documentId, (transaction) =>
      this.processOwned(transaction, scope, documentId, force, stallsExhausted)
    );
  }

  private async processOwned(
    transaction: DocumentTransaction,
    scope: TenantScope,
    documentId: string,
    force: boolean,
    stallsExhausted: boolean
  ): Promise<DocumentProcessingResult> {
    const document = await this.claim(transaction, documentId, force);
    if (document.status === 'indexed' && !force) {
      await this.replacePriorDocument(transaction, scope.tenantId, document);
      return { documentId, status: 'already_indexed', chunks: 0 };
    }
    let count: number;
    try {
      if (stallsExhausted)
        throw new UnrecoverableError('Document worker exceeded the stalled job limit');
      if (document.storage_key !== this.storage.keyFor(scope.tenantId, document.id))
        throw new Error('Document storage key does not match its owner');
      const extracted = await extractorFor(document.mime_type, [
        new PlainTextExtractor(),
        new PdfExtractor(),
        new OfficeExtractor()
      ]).extract(await this.storage.get(document.storage_key));
      const chunks = chunkText(extracted.map((page) => page.text).join('\n'));
      if (!chunks.length) throw new Error('No extractable text found');

      const credential = await transaction(async (client) => {
        const changed = await client.query(
          "UPDATE documents SET status='chunking',progress=40,updated_at=now() WHERE id=$1 AND status='extracting' RETURNING id",
          [document.id]
        );
        if (!changed.rows.length) throw new Error('Document no longer processing');
        const result = await client.query<Credential>(
          "SELECT provider,model,encrypted_secret,configuration FROM provider_credentials WHERE kind='embedding' AND tenant_id=app_tenant_id() AND replaced_at IS NULL ORDER BY created_at DESC LIMIT 1"
        );
        return result.rows[0];
      });
      if (!credential) throw new Error('Embedding provider is not configured');

      await transaction(async (client) => {
        const changed = await client.query(
          "UPDATE documents SET status='embedding',progress=65,updated_at=now() WHERE id=$1 AND status='chunking' RETURNING id",
          [document.id]
        );
        if (!changed.rows.length) throw new Error('Document no longer processing');
      });
      const vectors = await meteredProviderCall(
        this.db,
        scope,
        { ...credential, kind: 'embedding', documentId },
        chunks.reduce((n, text) => n + Buffer.byteLength(text), 0),
        () =>
          this.providers
            .resolve({ provider: credential.provider, configuration: credential.configuration })
            .embed({
              model: credential.model,
              credential: decryptCredential(credential.encrypted_secret),
              text: chunks
            })
      );
      validateVectors(vectors.vectors, chunks.length);

      await this.persistIndexed(transaction, document, credential, chunks, vectors);
      count = chunks.length;
    } catch (error) {
      await this.markFailed(transaction, documentId, error);
      throw error;
    }
    // Cleanup is resumable even if the previous delivery committed indexing before it died.
    await this.replacePriorDocument(transaction, scope.tenantId, document);
    return { documentId, status: 'indexed', chunks: count };
  }

  private async claim(
    transaction: DocumentTransaction,
    documentId: string,
    force: boolean
  ): Promise<DocumentRecord> {
    return transaction(async (client) => {
      const result = await client.query<DocumentRecord>(
        'SELECT id,storage_key,mime_type,replaces_document_id,status,error_code FROM documents WHERE id=$1 AND tenant_id=app_tenant_id() AND deleted_at IS NULL FOR UPDATE',
        [documentId]
      );
      const document = result.rows[0];
      if (!document) throw new Error('Document not found');
      if (document.error_code === 'DELETE_FAILED')
        throw new Error('Document deletion requires retry');
      if (document.error_code === 'UPLOAD_INCOMPLETE') throw new Error('Upload was not confirmed');
      if (document.status === 'indexed' && !force) return document;
      if (['deleting', 'deleted'].includes(document.status))
        throw new Error('Document is being deleted');
      await client.query(
        "UPDATE documents SET status='extracting',progress=10,error_code=NULL,error_message=NULL,updated_at=now() WHERE id=$1",
        [document.id]
      );
      return document;
    });
  }

  private async persistIndexed(
    transaction: DocumentTransaction,
    document: DocumentRecord,
    credential: Credential,
    chunks: string[],
    vectors: { vectors: number[][]; inputTokens: number }
  ) {
    await transaction(async (client) => {
      const current = await client.query<{ id: string }>(
        "SELECT id FROM documents WHERE id=$1 AND tenant_id=app_tenant_id() AND status='embedding' AND deleted_at IS NULL FOR UPDATE",
        [document.id]
      );
      if (!current.rows[0]) throw new Error('Document was deleted before indexing completed');
      await client.query('DELETE FROM document_chunks WHERE document_id=$1', [document.id]);
      for (let index = 0; index < chunks.length; index++) {
        const chunk = await client.query<{ id: string }>(
          'INSERT INTO document_chunks (tenant_id,document_id,chunk_index,content) VALUES (app_tenant_id(),$1,$2,$3) RETURNING id',
          [document.id, index, chunks[index]]
        );
        const vector = `[${vectors.vectors[index]!.join(',')}]`;
        await client.query(
          'INSERT INTO embeddings (tenant_id,chunk_id,provider,model,dimensions,embedding) VALUES (app_tenant_id(),$1,$2,$3,$4,$5::vector)',
          [
            chunk.rows[0]!.id,
            credential.provider,
            credential.model,
            vectors.vectors[index]!.length,
            vector
          ]
        );
      }
      const persisted = await client.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM embeddings e JOIN document_chunks c ON c.id=e.chunk_id WHERE c.document_id=$1 AND e.tenant_id=app_tenant_id()',
        [document.id]
      );
      if (Number(persisted.rows[0]?.count ?? 0) !== chunks.length)
        throw new Error('Embedding persistence did not complete');
      await client.query(
        "UPDATE documents SET status='indexed',progress=100,error_code=NULL,error_message=NULL,updated_at=now() WHERE id=$1",
        [document.id]
      );
    });
  }

  private async replacePriorDocument(
    transaction: DocumentTransaction,
    tenantId: string,
    document: DocumentRecord
  ) {
    if (!document.replaces_document_id) return;
    const prior = await transaction(async (client) => {
      const lock = await client.query<{ owned: boolean }>(
        'SELECT pg_try_advisory_xact_lock(' + documentLockKey + ') AS owned',
        [tenantId, document.replaces_document_id]
      );
      if (!lock.rows[0]?.owned) throw new Error('Replacement source is still processing');
      const result = await client.query<{ id: string; storage_key: string }>(
        'SELECT id,storage_key FROM documents WHERE id=$1 AND tenant_id=app_tenant_id() AND deleted_at IS NULL FOR UPDATE',
        [document.replaces_document_id]
      );
      const old = result.rows[0];
      if (!old) return null;
      await client.query("UPDATE documents SET status='deleting',updated_at=now() WHERE id=$1", [
        old.id
      ]);
      return old;
    });
    if (!prior) return;
    if (prior.storage_key !== this.storage.keyFor(tenantId, prior.id))
      throw new Error('Document storage key does not match its owner');
    await this.storage.remove(prior.storage_key);
    await transaction(async (client) => {
      await client.query('DELETE FROM documents WHERE id=$1 AND tenant_id=app_tenant_id()', [
        prior.id
      ]);
    });
  }

  private async markFailed(transaction: DocumentTransaction, documentId: string, error: unknown) {
    // Persist only diagnostics safe for tenant-facing document listings.
    const known = [
      'No extractable text found',
      'Embedding provider is not configured',
      'Embedding persistence did not complete',
      'Embedding provider returned an incomplete response',
      'Embedding provider returned invalid vector dimensions',
      'Document storage key does not match its owner'
    ];
    const message =
      error instanceof ProviderError
        ? 'Embedding provider failed: ' + error.code
        : error instanceof Error && known.includes(error.message)
          ? error.message
          : 'Document processing failed';

    await transaction(async (client) => {
      await client.query(
        "UPDATE documents SET status='failed',progress=0,retry_count=retry_count+1,error_code='PROCESSING_FAILED',error_message=$1,updated_at=now() WHERE id=$2 AND tenant_id=app_tenant_id() AND status IN ('extracting','chunking','embedding') AND deleted_at IS NULL",
        [message, documentId]
      );
    });
  }
}

function validateVectors(vectors: number[][], expectedCount: number) {
  if (vectors.length !== expectedCount)
    throw new Error('Embedding provider returned an incomplete response');
  const dimensions = vectors[0]?.length;
  if (
    !dimensions ||
    vectors.some(
      (vector) => vector.length !== dimensions || vector.some((x) => !Number.isFinite(x))
    )
  )
    throw new Error('Embedding provider returned invalid vector dimensions');
}
