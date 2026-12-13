import type { ScopedClient } from '@rag/database';
import { z } from 'zod';

const stage = z.enum(['new', 'contacted', 'qualified', 'closed']);
const reply = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'cache-control': 'private, no-store' } });
const invalid = () => reply({ error: 'INVALID_INPUT' }, 400);
export async function listLeads(c: ScopedClient, params: URLSearchParams) {
  const page = params.get('page'),
    q = params.get('q')?.trim() ?? '',
    status = params.get('status') || '',
    follow = params.get('follow') || '';
  if (
    (page !== null && !/^[1-9]\d{0,5}$/.test(page)) ||
    q.length > 160 ||
    q.includes('\0') ||
    (status && !stage.safeParse(status).success) ||
    !['', 'due', 'scheduled', 'converted'].includes(follow)
  )
    return invalid();
  const result = await c.query(
    `WITH matches AS (
SELECT l.* FROM leads l WHERE tenant_id=app_tenant_id()
AND ($1='' OR strpos(lower(coalesce(name,'')||' '||coalesce(email,'')),lower($1))>0)
AND ($2='' OR status::text=$2)
AND ($3='' OR ($3='due' AND status<>'closed' AND follow_up<=(now() AT TIME ZONE 'UTC')::date)
OR ($3='scheduled' AND status<>'closed' AND follow_up IS NOT NULL)
OR ($3='converted' AND EXISTS(SELECT 1 FROM prospect_demos d WHERE d.tenant_id=l.tenant_id AND d.lead_id=l.id AND d.converted_at IS NOT NULL)))
ORDER BY created_at DESC,id DESC LIMIT $4 OFFSET $5)
SELECT m.id,email,name,consented_at,status,notes,m.created_at,revision,follow_up::text AS follow_up,conversation_id,
(SELECT count(*)::int FROM prospect_demos d WHERE d.tenant_id=m.tenant_id AND d.lead_id=m.id) AS demos,
(SELECT max(converted_at) FROM prospect_demos d WHERE d.tenant_id=m.tenant_id AND d.lead_id=m.id) AS converted_at,
ARRAY(SELECT json_build_object('status',a.metadata->>'status','at',a.created_at,'followUp',a.metadata->>'followUp')
FROM audit_logs a WHERE a.tenant_id=m.tenant_id AND a.target_id=m.id AND a.action='lead.updated' AND a.target_type='lead' ORDER BY a.created_at DESC,a.id DESC LIMIT 10) AS history
FROM matches m ORDER BY m.created_at DESC,m.id DESC`,
    [q, status, follow, page ? 21 : 100, page ? (Number(page) - 1) * 20 : 0]
  );
  return reply(
    page ? { items: result.rows.slice(0, 20), hasNext: result.rows.length > 20 } : result.rows
  );
}

const patch = z.strictObject({
  status: stage,
  notes: z
    .string()
    .max(4000)
    .refine((s) => !s.includes('\0'))
    .optional(),
  followUp: z.iso
    .date()
    .refine((s) => !s.startsWith('0000'))
    .nullable()
    .optional(),
  revision: z.number().int().nonnegative().optional()
});
export async function editLead(c: ScopedClient, id: string, input: unknown) {
  const parsed = patch.safeParse(input);
  if (!parsed.success) return invalid();
  const v = parsed.data;
  const row = (
    await c.query(
      'SELECT status,notes,revision,follow_up::text AS follow_up FROM leads WHERE tenant_id=app_tenant_id() AND id=$1 FOR UPDATE',
      [id]
    )
  ).rows[0];
  if (!row) return reply({ error: 'NOT_FOUND' }, 404);
  if (v.revision !== undefined && v.revision !== row.revision)
    return reply({ error: 'LEAD_CHANGED' }, 409);
  const due = v.status === 'closed' ? null : v.followUp === undefined ? row.follow_up : v.followUp;
  const notes = v.notes ?? row.notes;
  if (row.status === v.status && row.notes === notes && row.follow_up === due)
    return reply({ id, ...row });
  const saved = (
    await c.query(
      'UPDATE leads SET status=$2,notes=$3,follow_up=$4,revision=revision+1,updated_at=clock_timestamp() WHERE tenant_id=app_tenant_id() AND id=$1 RETURNING id,status,notes,revision,follow_up::text AS follow_up',
      [id, v.status, notes, due]
    )
  ).rows[0]!;
  await c.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id,metadata,created_at) VALUES(app_tenant_id(),app_user_id(),'lead.updated','lead',$1,$2::jsonb,clock_timestamp())",
    [id, JSON.stringify({ status: v.status, followUp: due, revision: saved.revision })]
  );
  return reply(saved);
}
