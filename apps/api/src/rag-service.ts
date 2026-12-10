import { meteredProviderCall, TokenBudgetExceeded } from './token-budget.js';
import type { Database, ScopedClient } from '@rag/database';
import { groundedMessages, ProviderError, ProviderRegistry, type ProviderResolver } from '@rag/rag';
import { decryptCredential } from '@rag/security';

type Credential = {
  provider: string;
  model: string;
  encrypted_secret: Buffer;
  configuration: unknown;
};
type RetrievedMemory = { id: string; title: string; content: string; scope: 'workspace' | 'user' };
type RetrievedChunk = {
  chunk_id: string;
  document_id: string;
  content: string;
  filename: string;
  distance: number;
};
type Question = { tenantId: string; userId: string; chatbotId: string; question: string };

export type RagResponse =
  | { status: 'no_context'; answer: null; sources: [] }
  | {
      status: 'answered';
      answer: string;
      sources: { documentId: string; chunkId: string; filename: string; distance: number }[];
      memorySources: { id: string; title: string; scope: 'workspace' | 'user' }[];
    };

export class RagService {
  constructor(
    private readonly db: Database,
    private readonly providers: ProviderResolver = new ProviderRegistry()
  ) {}

  async answer(input: Question): Promise<RagResponse> {
    const { instructions, chat, embedding, workspaceMemoryEnabled, personalMemoryEnabled } =
      await this.db.withTenantScope(input, async (client) => {
        const bot = await client.query<{
          instructions: string;
          workspace_memory_enabled: boolean;
          personal_memory_enabled: boolean;
        }>(
          'SELECT instructions,workspace_memory_enabled,personal_memory_enabled FROM chatbots WHERE id=$1 AND tenant_id=app_tenant_id() AND is_active=true',
          [input.chatbotId]
        );
        if (!bot.rows[0]) throw new RagServiceError('CHATBOT_UNAVAILABLE');

        const chat = await this.credential(client, 'chat');
        const embedding = await this.credential(client, 'embedding');
        if (!chat) throw new RagServiceError('CHAT_PROVIDER_UNCONFIGURED');
        if (!embedding) throw new RagServiceError('EMBEDDING_PROVIDER_UNCONFIGURED');

        return {
          instructions: bot.rows[0].instructions,
          chat,
          embedding,
          workspaceMemoryEnabled: bot.rows[0].workspace_memory_enabled,
          personalMemoryEnabled: bot.rows[0].personal_memory_enabled
        };
      });
    let queryVector;
    try {
      queryVector = await meteredProviderCall(
        this.db,
        input,
        { ...embedding, kind: 'embedding', chatbotId: input.chatbotId },
        Buffer.byteLength(input.question),
        () =>
          this.providers.resolve(embedding).embed({
            model: embedding.model,
            credential: decryptCredential(embedding.encrypted_secret),
            text: [input.question]
          })
      );
    } catch (error) {
      throw new RagServiceError(
        error instanceof TokenBudgetExceeded
          ? 'USAGE_QUOTA_EXCEEDED'
          : error instanceof ProviderError && error.status === 429
            ? 'PROVIDER_RATE_LIMITED'
            : 'EMBEDDING_PROVIDER_FAILED',
        error
      );
    }
    const vector = queryVector.vectors[0];
    if (!vector?.length || vector.some((value) => !Number.isFinite(value)))
      throw new RagServiceError('EMBEDDING_PROVIDER_FAILED');
    // Distances are model-specific. A merely positive cosine similarity admits
    // unrelated topics with Gemini Embedding 001.
    const maxDistance =
      embedding.provider === 'gemini' && embedding.model === 'gemini-embedding-001' ? 0.4 : 1;
    const chunks = await this.db.withTenantScope(input, (client) =>
      client.query<RetrievedChunk>(
        "SELECT dc.id AS chunk_id,d.id AS document_id,dc.content,d.filename,(e.embedding <=> $2::vector) AS distance FROM embeddings e JOIN document_chunks dc ON dc.id=e.chunk_id AND dc.tenant_id=e.tenant_id JOIN documents d ON d.id=dc.document_id AND d.tenant_id=dc.tenant_id JOIN knowledge_sources ks ON ks.id=d.knowledge_source_id AND ks.tenant_id=d.tenant_id WHERE e.tenant_id=app_tenant_id() AND d.tenant_id=app_tenant_id() AND (ks.chatbot_id=$1 OR ks.chatbot_id IS NULL) AND d.status='indexed' AND d.deleted_at IS NULL AND e.model=$3 AND e.dimensions=$4 AND e.provider=$5 AND CASE WHEN vector_dims(e.embedding)=$4 THEN (e.embedding <=> $2::vector) < $6 ELSE false END ORDER BY e.embedding <=> $2::vector LIMIT 8",
        [
          input.chatbotId,
          `[${vector.join(',')}]`,
          embedding.model,
          vector.length,
          embedding.provider,
          maxDistance
        ]
      )
    );
    const memories = await this.db.withTenantScope(input, (client) =>
      client.query<RetrievedMemory>(
        `SELECT id,title,content,memory_scope AS scope
           FROM agent_memories
          WHERE tenant_id=app_tenant_id() AND expires_at>statement_timestamp()
            AND (chatbot_id IS NULL OR chatbot_id=$1)
            AND ((memory_scope='workspace' AND $2::boolean)
              OR (memory_scope='user' AND owner_user_id=app_user_id() AND $3::boolean))
            AND to_tsvector('simple',title || ' ' || content) @@ websearch_to_tsquery('simple',$4)
          ORDER BY ts_rank_cd(to_tsvector('simple',title || ' ' || content),
                              websearch_to_tsquery('simple',$4)) DESC,updated_at DESC
          LIMIT 5`,
        [
          input.chatbotId,
          workspaceMemoryEnabled,
          personalMemoryEnabled,
          memorySearchQuery(input.question)
        ]
      )
    );
    if (!chunks.rows.length && !memories.rows.length)
      return { status: 'no_context', answer: null, sources: [] };

    const context = [
      ...chunks.rows.map((chunk) => ({
        source: `Document: ${chunk.filename}`,
        text: chunk.content
      })),
      ...memories.rows.map((memory) => ({
        source: `Memory: ${memory.title}`,
        text: memory.content
      }))
    ];
    // Reserve the UTF-8 size of the serialized prompt, including message framing.
    const promptBytes = Buffer.byteLength(
      JSON.stringify(groundedMessages({ instructions, context, question: input.question }))
    );
    let completion;
    try {
      completion = await meteredProviderCall(
        this.db,
        input,
        { ...chat, kind: 'chat', chatbotId: input.chatbotId },
        promptBytes,
        (maxOutputTokens) =>
          this.providers.resolve(chat).answer({
            model: chat.model,
            credential: decryptCredential(chat.encrypted_secret),
            instructions,
            question: input.question,
            context,
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens })
          })
      );
    } catch (error) {
      throw new RagServiceError(
        error instanceof TokenBudgetExceeded
          ? 'USAGE_QUOTA_EXCEEDED'
          : error instanceof ProviderError && error.status === 429
            ? 'PROVIDER_RATE_LIMITED'
            : 'CHAT_PROVIDER_FAILED',
        error
      );
    }
    return {
      status: 'answered',
      answer: completion.text,
      sources: chunks.rows.map((chunk) => ({
        documentId: chunk.document_id,
        chunkId: chunk.chunk_id,
        filename: chunk.filename,
        distance: Number(chunk.distance)
      })),
      memorySources: memories.rows.map((memory) => ({
        id: memory.id,
        title: memory.title,
        scope: memory.scope
      }))
    };
  }

  private async credential(
    client: ScopedClient,
    kind: 'chat' | 'embedding'
  ): Promise<Credential | undefined> {
    const result = await client.query<Credential>(
      'SELECT provider,model,encrypted_secret,configuration FROM provider_credentials WHERE kind=$1 AND tenant_id=app_tenant_id() AND replaced_at IS NULL ORDER BY created_at DESC LIMIT 1',
      [kind]
    );
    return result.rows[0];
  }
}

function memorySearchQuery(question: string) {
  const terms = [...new Set(question.toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].slice(
    0,
    12
  );
  return terms.map((term) => `"${term}"`).join(' OR ');
}

export class RagServiceError extends Error {
  constructor(
    public readonly code:
      | 'CHATBOT_UNAVAILABLE'
      | 'CHAT_PROVIDER_UNCONFIGURED'
      | 'EMBEDDING_PROVIDER_UNCONFIGURED'
      | 'EMBEDDING_PROVIDER_FAILED'
      | 'CHAT_PROVIDER_FAILED'
      | 'PROVIDER_RATE_LIMITED'
      | 'USAGE_QUOTA_EXCEEDED',
    cause?: unknown
  ) {
    super(code, cause === undefined ? undefined : { cause });
  }
}
