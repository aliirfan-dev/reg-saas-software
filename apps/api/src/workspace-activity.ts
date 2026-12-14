import type { ScopedClient } from '@rag/database';

// Keep a closed event vocabulary. Never project metadata, actor IDs, chat text,
// private memory activity or delivery URLs into this owner-facing history.
const visible = [
  'customer.profile_updated',
  'workspace.email_verified',
  'workspace.phone_verified',
  'lead.follow_up_due',
  'document.indexed',
  'widget.snippet_found',
  'widget.snippet_missing',
  'widget.observed',
  'document.failed',
  'run.awaiting_approval',
  'run.completed',
  'run.failed',
  'usage.rate_limited',
  'usage.unconfirmed',
  'quota.chatbots_reached',
  'quota.documents_reached',
  'quota.storage_reached',
  'quota.requests_reached',
  'quota.tokens_reached',
  'run.signal',
  'support.opened',
  'support.replied',
  'support.escalated',
  'support.resolved',
  'support.closed',
  'support.feedback',
  'workflow.saved',
  'workflow.submitted',
  'workflow.approve',
  'workflow.cancel',
  'workflow.active',
  'workflow.paused',
  'workflow.archived',
  'invoice.created',
  'invoice.zero_balance_settled',
  'invoice.credited',
  'payment.recorded',
  'payment.unconfirmed',
  'subscription.assigned',
  'subscription.settled',
  'subscription.renewed',
  'subscription.cancel-now',
  'subscription.cancel-at-end',
  'subscription.suspend',
  'subscription.resume',
  'checkout.requested',
  'checkout.pending',
  'checkout.review',
  'checkout.declined',
  'checkout.settled'
];
export async function workspaceActivity(c: ScopedClient, page: number) {
  const result = await c.query<{ event: string; at: Date }>(
    `
 WITH timeline AS (
 SELECT id,created_at,'workspace.registered' AS event FROM tenants WHERE id=app_tenant_id()
 UNION ALL SELECT id,created_at,'assistant.created' FROM chatbots WHERE tenant_id=app_tenant_id()
 UNION ALL SELECT id,created_at,'document.uploaded' FROM documents WHERE tenant_id=app_tenant_id() AND deleted_at IS NULL AND error_code IS DISTINCT FROM 'UPLOAD_INCOMPLETE' AND error_code IS DISTINCT FROM 'DELETE_FAILED'
 UNION ALL SELECT id,created_at,action FROM audit_logs WHERE tenant_id=app_tenant_id() AND action=ANY($1::text[])
 UNION ALL (SELECT id,created_at,'chat.first_success' FROM usage_records WHERE tenant_id=app_tenant_id() AND kind='chat' AND outcome='succeeded' ORDER BY created_at,id LIMIT 1)
 )
 SELECT event,created_at AS at FROM timeline ORDER BY created_at DESC,id DESC,event LIMIT 21 OFFSET $2`,
    [visible, (page - 1) * 20]
  );
  return { items: result.rows.slice(0, 20), hasNext: result.rows.length > 20, page };
}
