import type { ScopedClient } from '@rag/database';
import { z } from 'zod';
const triage = z.strictObject({
  priority: z.enum(['low', 'normal', 'high', 'urgent']),
  department: z.enum(['support', 'engineering', 'billing', 'privacy']),
  assignment: z.enum(['take', 'keep', 'release', 'assign']),
  operator: z.email().max(254).optional(),
  revision: z.number().int().min(0).max(2147483646)
});
const feedback = z.strictObject({
  rating: z.number().int().min(1).max(5),
  comment: z
    .string()
    .trim()
    .max(1000)
    .refine((s) => !s.includes('\0'))
});
export async function ticketAction(
  c: ScopedClient,
  staff: boolean,
  ticket: string,
  op: string,
  input: unknown
) {
  const reply = (v: unknown, status = 200) =>
    Response.json(v, { status, headers: { 'cache-control': 'private, no-store' } });
  if ((op === 'triage') !== staff) return reply({ error: 'FORBIDDEN' }, 403);
  const row = (
    await c.query(
      'SELECT status,priority,department,assigned_to,triage_revision FROM support_tickets WHERE tenant_id=app_tenant_id() AND id=$1 FOR UPDATE',
      [ticket]
    )
  ).rows[0];
  if (!row) return reply({ error: 'NOT_FOUND' }, 404);
  if (op === 'triage') {
    const check = triage.safeParse(input);
    if (!check.success) return reply({ error: 'INVALID_INPUT' }, 400);
    const v = check.data;
    if (row.triage_revision !== v.revision || row.status === 'closed')
      return reply({ error: 'TICKET_CHANGED' }, 409);
    if ((v.assignment === 'assign') !== Boolean(v.operator))
      return reply({ error: 'INVALID_INPUT' }, 400);
    const target = v.operator
      ? (
          await c.query(
            "SELECT id FROM users WHERE email=$1 AND is_super_admin AND status='active' FOR SHARE",
            [v.operator.toLowerCase()]
          )
        ).rows[0]
      : undefined;
    if (v.operator && !target) return reply({ error: 'OPERATOR_UNAVAILABLE' }, 409);
    const update = (
      await c.query(
        "UPDATE support_tickets SET priority=$2,department=$3,assigned_to=CASE $4 WHEN 'take' THEN app_user_id() WHEN 'assign' THEN $5::uuid WHEN 'release' THEN NULL ELSE assigned_to END,triage_revision=triage_revision+1,updated_at=now() WHERE tenant_id=app_tenant_id() AND id=$1 RETURNING priority,department,assigned_to,triage_revision",
        [ticket, v.priority, v.department, v.assignment, target?.id ?? null]
      )
    ).rows[0]!;
    await c.query(
      "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id,metadata) VALUES(app_tenant_id(),app_user_id(),'support.triaged','support_ticket',$1,$2::jsonb)",
      [ticket, JSON.stringify(update)]
    );
    return reply(update);
  }
  if (!['closed', 'resolved'].includes(row.status))
    return reply({ error: 'TICKET_UNRESOLVED' }, 409);
  const check = feedback.safeParse(input);
  if (!check.success) return reply({ error: 'INVALID_INPUT' }, 400);
  const { rating, comment } = check.data;
  const saved = await c.query(
    'INSERT INTO support_feedback(tenant_id,ticket_id,author_id,rating,comment) VALUES(app_tenant_id(),$1,app_user_id(),$2,$3) ON CONFLICT DO NOTHING RETURNING rating',
    [ticket, rating, comment]
  );
  if (!saved.rows.length) {
    const prior = (
      await c.query(
        'SELECT rating,comment FROM support_feedback WHERE tenant_id=app_tenant_id() AND ticket_id=$1 AND author_id=app_user_id()',
        [ticket]
      )
    ).rows[0];
    return prior?.rating === rating && prior.comment === comment
      ? reply({ rating })
      : reply({ error: 'FEEDBACK_ALREADY_RECORDED' }, 409);
  }
  await c.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),'support.feedback','support_ticket',$1)",
    [ticket]
  );
  return reply({ rating }, 201);
}
