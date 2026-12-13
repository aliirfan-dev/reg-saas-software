import type { ScopedClient } from '@rag/database';
import { uuidPattern } from './admin-directory.js';

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
const failure = (error: string, status: number) => reply({ error }, status);
const statuses = ['open', 'in_progress', 'waiting_for_customer', 'escalated', 'resolved', 'closed'];
const fields =
  'id,subject,description,conversation_id,category,status,priority,department,assigned_to,triage_revision,created_at,updated_at';

export async function handleSupport(
  client: ScopedClient,
  user: string,
  staff: boolean,
  method: string,
  ticket: string | undefined,
  params: URLSearchParams,
  input: unknown
) {
  if (ticket && !uuidPattern.test(ticket)) return failure('INVALID_TICKET', 400);
  if (method === 'GET') {
    if (!ticket) {
      const page = Number(params.get('page') ?? 1);
      if (!Number.isSafeInteger(page) || page < 1 || page > 100000)
        return failure('INVALID_PAGE', 400);
      const result = await client.query(
        'SELECT id,subject,category,status,created_at,updated_at,updated_at::text AS revision FROM support_tickets WHERE tenant_id=app_tenant_id() ORDER BY created_at DESC,id DESC LIMIT 26 OFFSET $1',
        [(page - 1) * 25]
      );
      return reply({ tickets: result.rows.slice(0, 25), hasNext: result.rows.length > 25 });
    }
    const item = await client.query(
      'SELECT ' + fields + ' FROM support_tickets WHERE tenant_id=app_tenant_id() AND id=$1',
      [ticket]
    );
    if (!item.rows[0]) return failure('NOT_FOUND', 404);
    const before = params.get('before');
    if (before !== null && !/^[1-9][0-9]{0,17}$/.test(before))
      return failure('INVALID_CURSOR', 400);
    const updates = await client.query(
      'SELECT id,message,status,actor_kind,created_at FROM support_updates WHERE tenant_id=app_tenant_id() AND ticket_id=$1 AND ($2::bigint IS NULL OR id<$2) ORDER BY id DESC LIMIT 51',
      [ticket, before]
    );
    const feedback = await client.query(
      'SELECT rating,comment,created_at FROM support_feedback WHERE tenant_id=app_tenant_id() AND ticket_id=$1 AND ($2 OR author_id=app_user_id()) ORDER BY created_at DESC LIMIT 50',
      [ticket, staff]
    );
    return reply({
      ticket: item.rows[0],
      guides: (
        await client.query(
          'SELECT a.slug,a.title,a.revision,a.category,g.linked_at FROM support_case_guides g JOIN public.current_product_articles() a USING(slug,revision) WHERE g.tenant_id=app_tenant_id() AND g.ticket_id=$1 ORDER BY g.linked_at DESC LIMIT 25',
          [ticket]
        )
      ).rows,
      activity: (
        await client.query(
          "SELECT action,created_at FROM audit_logs WHERE tenant_id=app_tenant_id() AND target_type='support_ticket' AND target_id=$1 AND action IN ('support.opened','support.guide_linked','support.triaged','support.escalated','support.in_progress','support.waiting_for_customer','support.replied','support.resolved','support.closed','support.feedback','support.open') ORDER BY created_at DESC,id DESC LIMIT 25",
          [ticket]
        )
      ).rows,
      ...(staff && item.rows[0].assigned_to
        ? {
            operator:
              (
                await client.query(
                  "SELECT email FROM users WHERE id=$1 AND is_super_admin AND status='active'",
                  [item.rows[0].assigned_to]
                )
              ).rows[0]?.email ?? null
          }
        : {}),
      feedback: feedback.rows,
      updates: updates.rows.slice(0, 50),
      hasOlder: updates.rows.length > 50
    });
  }
  if (method !== 'POST') return failure('METHOD_NOT_ALLOWED', 405);
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return failure('INVALID_INPUT', 400);
  const v = input as Record<string, unknown>,
    key = v.requestId;
  if (typeof key !== 'string' || !uuidPattern.test(key)) return failure('INVALID_REQUEST_ID', 400);
  const bounded = (value: unknown, max: number) =>
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= max &&
    !value.includes('\0')
      ? value.trim()
      : null;
  const audit = async (action: string, id: string) =>
    client.query(
      "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),$1,$2,'support_ticket',$3)",
      [user, action, id]
    );
  if (!ticket) {
    const subject = bounded(v.subject, 160),
      description = bounded(v.description, 4000),
      category = v.category;
    if (
      !subject ||
      !description ||
      typeof category !== 'string' ||
      !['technical', 'billing', 'privacy', 'other'].includes(category)
    )
      return failure('INVALID_INPUT', 400);
    const conversation = v.conversationId ?? null;
    if (conversation !== null) {
      if (typeof conversation !== 'string' || !uuidPattern.test(conversation))
        return failure('INVALID_CONVERSATION', 400);
      if (
        !(
          await client.query(
            'SELECT id FROM conversations WHERE id=$1 AND tenant_id=app_tenant_id() FOR KEY SHARE',
            [conversation]
          )
        ).rows.length
      )
        return failure('NOT_FOUND', 404);
    }
    const inserted = await client.query(
      'INSERT INTO support_tickets(tenant_id,opened_by,request_id,subject,description,category,conversation_id) VALUES(app_tenant_id(),$1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,opened_by,request_id) DO NOTHING RETURNING ' +
        fields,
      [user, key, subject, description, category, conversation]
    );
    if (inserted.rows[0]) {
      await audit('support.opened', inserted.rows[0].id);
      return reply(inserted.rows[0], 201);
    }
    const prior = (
      await client.query(
        'SELECT ' +
          fields +
          ' FROM support_tickets WHERE tenant_id=app_tenant_id() AND opened_by=$1 AND request_id=$2',
        [user, key]
      )
    ).rows[0];
    return prior &&
      prior.subject === subject &&
      prior.description === description &&
      prior.category === category &&
      prior.conversation_id === conversation
      ? reply(prior)
      : failure('IDEMPOTENCY_CONFLICT', 409);
  }
  const message = bounded(v.message, 4000),
    desired = v.status;
  if (!message || typeof desired !== 'string' || !statuses.includes(desired))
    return failure('INVALID_INPUT', 400);
  const row = (
    await client.query(
      'SELECT status FROM support_tickets WHERE tenant_id=app_tenant_id() AND id=$1 FOR UPDATE',
      [ticket]
    )
  ).rows[0];
  if (!row) return failure('NOT_FOUND', 404);
  const prior = (
    await client.query(
      'SELECT message,status,id FROM support_updates WHERE tenant_id=app_tenant_id() AND ticket_id=$1 AND actor_id=$2 AND request_id=$3',
      [ticket, user, key]
    )
  ).rows[0];
  if (prior)
    return prior.message === message && prior.status === desired
      ? reply({ id: prior.id })
      : failure('IDEMPOTENCY_CONFLICT', 409);
  if (v.expectedStatus !== row.status) return failure('TICKET_CHANGED', 409);
  if (row.status === 'closed') return failure('TICKET_CLOSED', 409);
  if (!staff && desired !== row.status && !['escalated', 'closed'].includes(desired))
    return failure('FORBIDDEN', 403);
  const update = (
    await client.query(
      'INSERT INTO support_updates(tenant_id,ticket_id,actor_id,actor_kind,request_id,message,status) VALUES(app_tenant_id(),$1,$2,$3,$4,$5,$6) RETURNING id',
      [ticket, user, staff ? 'staff' : 'customer', key, message, desired]
    )
  ).rows[0]!;
  await client.query(
    'UPDATE support_tickets SET status=$2,updated_at=now() WHERE tenant_id=app_tenant_id() AND id=$1',
    [ticket, desired]
  );
  await audit('support.' + (desired === row.status ? 'replied' : desired), ticket);
  return reply(update, 201);
}
