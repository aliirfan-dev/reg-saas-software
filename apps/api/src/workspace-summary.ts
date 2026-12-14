import type { ScopedClient } from '@rag/database';
import { getEntitlement } from './billing/entitlements.js';

export async function workspaceSummary(client: ScopedClient) {
  const result = await client.query(`
    SELECT id,name,status,created_at,
      (SELECT count(*)::int FROM chatbots WHERE tenant_id=t.id) AS bots,
      (SELECT count(*)::int FROM documents WHERE tenant_id=t.id AND deleted_at IS NULL) AS documents,
      EXISTS(SELECT 1 FROM documents WHERE tenant_id=t.id AND deleted_at IS NULL AND error_code IS DISTINCT FROM 'UPLOAD_INCOMPLETE' AND status NOT IN ('deleting','deleted') AND error_code IS DISTINCT FROM 'DELETE_FAILED') AS uploaded,
      (SELECT count(*)::int FROM documents WHERE tenant_id=t.id AND deleted_at IS NULL AND status='indexed') AS indexed,
      (SELECT count(*)::int FROM tenant_memberships WHERE tenant_id=t.id) AS members,
      (SELECT count(*)::int FROM conversations WHERE tenant_id=t.id) AS conversations,
      EXISTS(SELECT 1 FROM usage_records WHERE tenant_id=t.id AND kind='chat' AND outcome='succeeded') AS answered,
      EXISTS(SELECT 1 FROM chatbots WHERE tenant_id=t.id AND is_active AND jsonb_array_length(allowed_domains)>0) AS website
    FROM tenants t WHERE id=app_tenant_id()`);
  const row = result.rows[0];
  if (!row) return null;
  const { subscription } = await getEntitlement(client);
  return {
    customerId: 'CUS-' + row.id.toUpperCase(),
    name: row.name,
    status: row.status,
    registeredAt: row.created_at,
    chatbotCount: row.bots,
    documentCount: row.documents,
    indexedDocumentCount: row.indexed,
    memberCount: row.members,
    conversationCount: row.conversations,
    subscription: subscription
      ? {
          plan: subscription.plan_name,
          status: subscription.status,
          periodEndsAt: subscription.ends_at
        }
      : null,
    onboarding: {
      chatbot: row.bots > 0,
      upload: row.uploaded,
      indexing: row.indexed > 0,
      allowedWebsite: row.website,
      answered: row.answered
    }
  };
}
