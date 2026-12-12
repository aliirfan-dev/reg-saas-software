import type { ScopedClient } from '@rag/database';
import { getEntitlement } from './billing/entitlements.js';
export async function chatbotDiagnostics(c: ScopedClient, botId: string) {
  const bot = (
    await c.query(
      'SELECT id,name,is_active,allowed_domains,chat_provider_credential_id FROM chatbots WHERE tenant_id=app_tenant_id() AND id=$1',
      [botId]
    )
  ).rows[0];
  if (!bot) return null;
  const docs = (
    await c.query(
      `WITH current_embedding AS (SELECT provider,model FROM provider_credentials
 WHERE tenant_id=app_tenant_id() AND kind='embedding' AND replaced_at IS NULL ORDER BY created_at DESC LIMIT 1)
 SELECT count(*)::int AS total,count(*) FILTER(WHERE status='failed')::int AS failed,
 count(*) FILTER(WHERE status IN ('queued','extracting','chunking','embedding'))::int AS processing,
 count(*) FILTER(WHERE status='indexed')::int AS indexed,
 count(*) FILTER(WHERE status='indexed' AND EXISTS(
 SELECT 1 FROM document_chunks dc JOIN embeddings e ON e.chunk_id=dc.id AND e.tenant_id=dc.tenant_id
 JOIN current_embedding config ON config.provider=e.provider AND config.model=e.model
 WHERE dc.tenant_id=app_tenant_id() AND dc.document_id=d.id AND e.embedding IS NOT NULL))::int AS with_matching_vectors
 FROM documents d JOIN knowledge_sources k ON k.id=d.knowledge_source_id AND k.tenant_id=d.tenant_id
 WHERE d.tenant_id=app_tenant_id() AND d.deleted_at IS NULL AND (k.chatbot_id=$1 OR k.chatbot_id IS NULL)`,
      [botId]
    )
  ).rows[0]!;
  const usage = (
    await c.query(
      `SELECT max(created_at) FILTER(WHERE kind='chat' AND outcome='succeeded') AS last_answer_at,
 count(*) FILTER(WHERE created_at>=now()-interval '24 hours')::int AS requests_last_day,
 coalesce(sum(input_tokens::bigint+output_tokens) FILTER(WHERE created_at>=now()-interval '24 hours'),0)::text AS tokens_last_day,
 coalesce(sum(estimated_cost_micros) FILTER(WHERE created_at>=now()-interval '24 hours'),0)::text AS estimated_cost_micros_last_day,
 avg(duration_ms) FILTER(WHERE created_at>=now()-interval '24 hours')::double precision AS average_latency_ms_last_day,
 count(duration_ms) FILTER(WHERE created_at>=now()-interval '24 hours')::int AS latency_samples_last_day,
 count(*) FILTER(WHERE outcome='failed' AND created_at>=now()-interval '24 hours')::int AS failed_last_day,
 count(*) FILTER(WHERE created_at>=now()-interval '30 days')::int AS requests_last_30_days,
 coalesce(sum(input_tokens::bigint+output_tokens) FILTER(WHERE created_at>=now()-interval '30 days'),0)::text AS tokens_last_30_days,
 coalesce(sum(estimated_cost_micros) FILTER(WHERE created_at>=now()-interval '30 days'),0)::text AS estimated_cost_micros_last_30_days,
 avg(duration_ms) FILTER(WHERE created_at>=now()-interval '30 days')::double precision AS average_latency_ms_last_30_days,
 count(duration_ms) FILTER(WHERE created_at>=now()-interval '30 days')::int AS latency_samples_last_30_days
 FROM usage_records WHERE tenant_id=app_tenant_id() AND chatbot_id=$1`,
      [botId]
    )
  ).rows[0]!;
  const configs = (
    await c.query(
      `SELECT DISTINCT ON(kind) kind,provider,model,validated_at FROM provider_credentials
       WHERE tenant_id=app_tenant_id() AND replaced_at IS NULL
         AND (kind <> 'chat' OR $1::uuid IS NULL OR id=$1)
       ORDER BY kind,created_at DESC`,
      [bot.chat_provider_credential_id]
    )
  ).rows;
  const { subscription, allowed } = await getEntitlement(c);
  return {
    chatbot: {
      id: bot.id,
      name: bot.name,
      enabled: bot.is_active,
      allowedOrigins: bot.allowed_domains
    },
    documents: docs,
    usage,
    providers: configs,
    entitlement: { usageAllowed: allowed, status: subscription?.status ?? 'unassigned' }
  };
}
