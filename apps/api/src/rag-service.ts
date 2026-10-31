import type { Database } from '@rag/database';
import { decryptCredential } from '@rag/security';
import { CompatibleProvider } from '@rag/rag';
export class RagService {
  constructor(private readonly db: Database) {}
  async answer(input: { tenantId: string; userId: string; chatbotId: string; question: string }) {
    return this.db.withTenantScope(input, async (c) => {
      const bot = await c.query<{ instructions: string }>(
        'SELECT instructions FROM chatbots WHERE id=$1 AND tenant_id=app_tenant_id() AND is_active=true',
        [input.chatbotId]
      );
      if (!bot.rows[0]) throw new Error('Chatbot unavailable');
      const credential = await c.query<{
        provider: string;
        model: string;
        encrypted_secret: Buffer;
      }>(
        "SELECT provider,model,encrypted_secret FROM provider_credentials WHERE kind='chat' AND tenant_id=app_tenant_id() AND replaced_at IS NULL ORDER BY created_at DESC LIMIT 1"
      );
      const cfg = credential.rows[0];
      if (!cfg) throw new Error('Chat provider is not configured');
      const chunks = await c.query<{ content: string; filename: string }>(
        "SELECT dc.content,d.filename FROM document_chunks dc JOIN documents d ON d.id=dc.document_id JOIN knowledge_sources ks ON ks.id=d.knowledge_source_id WHERE dc.tenant_id=app_tenant_id() AND (ks.chatbot_id=$1 OR ks.chatbot_id IS NULL) AND d.status='indexed' LIMIT 8",
        [input.chatbotId]
      );
      if (!chunks.rows.length) throw new Error('No indexed knowledge available');
      const result = await new CompatibleProvider(
        cfg.provider === 'nvidia' ? 'https://integrate.api.nvidia.com/v1' : undefined
      ).answer({
        model: cfg.model,
        credential: decryptCredential(cfg.encrypted_secret),
        instructions: bot.rows[0].instructions,
        question: input.question,
        context: chunks.rows.map((x) => ({ source: x.filename, text: x.content }))
      });
      await c.query(
        "INSERT INTO usage_records (tenant_id,chatbot_id,kind,outcome,provider,model,input_tokens,output_tokens) VALUES (app_tenant_id(),$1,'chat','succeeded',$2,$3,$4,$5)",
        [input.chatbotId, cfg.provider, cfg.model, result.inputTokens, result.outputTokens]
      );
      return { answer: result.text, sources: [...new Set(chunks.rows.map((x) => x.filename))] };
    });
  }
}
