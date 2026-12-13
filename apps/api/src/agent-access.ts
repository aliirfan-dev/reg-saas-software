import { handleSupport } from './support.js';
import { z } from 'zod';
import { customerHealth, capacitySummary } from './customer-health.js';
import { randomBytes } from 'node:crypto';
import { hashToken } from '@rag/security';
import type { ScopedClient } from '@rag/database';
import { uuidPattern } from './admin-directory.js';
import { workspaceSummary } from './workspace-summary.js';
import type { ApiPrincipal } from './auth.js';

const response = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
const fail = (error: string, status: number) => response({ error }, status);
const purposes = z.enum([
  'account:read',
  'billing:read',
  'tickets:read',
  'tickets:escalate',
  'health:read',
  'payments:read',
  'crm:read',
  'usage:read'
]);
const secret = () => randomBytes(32).toString('base64url');
const tokenFormat = /^[A-Za-z0-9_-]{43}$/;
function record(c: ScopedClient, user: string, action: string, id: string) {
  return c.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),$1,$2,'support_agent',$3)",
    [user, action, id]
  );
}

export async function manageAgentAccess(
  c: ScopedClient,
  principal: ApiPrincipal,
  tenant: string,
  op: string,
  method: string,
  input: unknown,
  page = '1'
) {
  const user = principal.userId;
  const data = (input ?? {}) as Record<string, unknown>;
  if (method === 'GET' && op === 'agents') {
    if (!/^[1-9]\d{0,5}$/.test(page)) return fail('INVALID_PAGE', 400);
    return response(
      (
        await c.query(
          'SELECT id,name,scope,created_at,revoked_at,expires_at,replaces_id,coalesce(expires_at<=clock_timestamp(),false) AS expired FROM support_agents WHERE tenant_id=app_tenant_id() ORDER BY revoked_at NULLS FIRST,created_at DESC,id DESC LIMIT 100 OFFSET $1',
          [(Number(page) - 1) * 100]
        )
      ).rows
    );
  }
  if (method === 'GET' && op === 'grants') {
    if (principal.memberships.get(tenant) !== 'client_owner') return fail('FORBIDDEN', 403);
    return response(
      (
        await c.query(`SELECT g.ticket_id,g.id,g.purpose,g.expires_at,a.name,a.id AS agent_id
      FROM support_grants g JOIN support_agents a ON (a.tenant_id,a.id)=(g.tenant_id,g.agent_id)
      WHERE g.tenant_id=app_tenant_id() AND g.granted_by=app_user_id() AND g.expires_at>clock_timestamp()
      AND g.revoked_at IS NULL AND g.consumed_at IS NULL AND a.revoked_at IS NULL
      AND (a.expires_at IS NULL OR a.expires_at>clock_timestamp())
      ORDER BY g.expires_at,g.id LIMIT 100`)
      ).rows.map(({ ticket_id, ...g }) => (ticket_id ? { ...g, ticket_id } : g))
    );
  }
  if (method !== 'POST') return fail('METHOD_NOT_ALLOWED', 405);
  if (op === 'agents') {
    if (!principal.isSuperAdmin) return fail('FORBIDDEN', 403);
    if (
      typeof data.name !== 'string' ||
      !data.name.trim() ||
      data.name.length > 100 ||
      data.name.includes('\0') ||
      (!purposes.safeParse(data.scope).success && data.scope !== 'knowledge:read')
    )
      return fail('INVALID_INPUT', 400);
    const key = secret();
    const row = (
      await c.query(
        'INSERT INTO support_agents(tenant_id,name,token_hash,scope) VALUES(app_tenant_id(),$1,$2,$3) RETURNING id,expires_at',
        [data.name.trim(), hashToken(key), data.scope]
      )
    ).rows[0]!;
    await record(c, user, 'support_agent.created', row.id);
    return response({ id: row.id, credential: key, expiresAt: row.expires_at }, 201);
  }
  if (op === 'revoke-grant') {
    if (typeof data.grantId !== 'string' || !uuidPattern.test(data.grantId))
      return fail('INVALID_INPUT', 400);
    const row = (
      await c.query(
        'UPDATE support_grants SET revoked_at=COALESCE(revoked_at,now()) WHERE tenant_id=app_tenant_id() AND granted_by=$1 AND id=$2 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp() RETURNING agent_id',
        [user, data.grantId]
      )
    ).rows[0];
    if (!row) return fail('NOT_FOUND', 404);
    await record(c, user, 'support_grant.revoked', row.agent_id);
    return response({ revoked: true });
  }
  if (typeof data.agentId !== 'string' || !uuidPattern.test(data.agentId))
    return fail('INVALID_INPUT', 400);
  if (op === 'revoke-agent' || op === 'rotate-agent') {
    if (!principal.isSuperAdmin) return fail('FORBIDDEN', 403);
    if (!z.strictObject({ agentId: z.uuid() }).safeParse(data).success)
      return fail('INVALID_INPUT', 400);
    const row = (
      await c.query(
        'UPDATE support_agents SET revoked_at=clock_timestamp() WHERE tenant_id=app_tenant_id() AND id=$1 AND revoked_at IS NULL RETURNING id,name,scope',
        [data.agentId]
      )
    ).rows[0];
    if (!row) return fail('NOT_FOUND', 404);
    await record(c, user, 'support_agent.revoked', row.id);
    await c.query(
      'UPDATE support_grants SET revoked_at=clock_timestamp() WHERE tenant_id=app_tenant_id() AND agent_id=$1 AND revoked_at IS NULL AND consumed_at IS NULL',
      [row.id]
    );
    if (op === 'rotate-agent') {
      const key = secret();
      const replacement = (
        await c.query(
          'INSERT INTO support_agents(tenant_id,name,scope,token_hash,replaces_id) VALUES(app_tenant_id(),$1,$2,$3,$4) RETURNING id,expires_at',
          [row.name, row.scope, hashToken(key), row.id]
        )
      ).rows[0]!;
      await record(c, user, 'support_agent.rotated', replacement.id);
      return response(
        { id: replacement.id, credential: key, expiresAt: replacement.expires_at },
        201
      );
    }
    return response({ revoked: true });
  }
  if (op !== 'grant' || !purposes.safeParse(data.purpose).success || data.consent !== true)
    return fail('INVALID_INPUT', 400);
  if (principal.memberships.get(tenant) !== 'client_owner') return fail('FORBIDDEN', 403);
  const write = data.purpose === 'tickets:escalate';
  if (
    write &&
    !z
      .strictObject({
        agentId: z.uuid(),
        consent: z.literal(true),
        purpose: z.literal('tickets:escalate'),
        ticketId: z.uuid(),
        revision: z.string().max(64)
      })
      .safeParse(data).success
  )
    return fail('INVALID_INPUT', 400);
  if (
    write &&
    !(
      await c.query(
        "SELECT 1 FROM support_tickets WHERE tenant_id=app_tenant_id() AND id=$1 AND updated_at::text=$2 AND status IN ('open','in_progress','waiting_for_customer') FOR SHARE",
        [data.ticketId, data.revision]
      )
    ).rows.length
  )
    return fail('TICKET_CHANGED', 409);
  const key = secret();
  const row = (
    await c.query(
      "INSERT INTO support_grants(tenant_id,agent_id,granted_by,token_hash,purpose,expires_at,ticket_id,ticket_revision) SELECT tenant_id,id,$2,$3,scope,least(expires_at,clock_timestamp()+interval '5 minutes'),$5,$6 FROM support_agents WHERE tenant_id=app_tenant_id() AND id=$1 AND scope=$4 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp()) AND EXISTS(SELECT 1 FROM tenants WHERE id=app_tenant_id() AND status NOT IN('suspended','cancelled','deleting')) FOR SHARE RETURNING id,expires_at",
      [
        data.agentId,
        user,
        hashToken(key),
        data.purpose,
        write ? data.ticketId : null,
        write ? data.revision : null
      ]
    )
  ).rows[0];
  if (!row) return fail('NOT_FOUND', 404);
  await record(c, user, 'support_grant.issued', data.agentId);
  return response({ grantId: row.id, expiresAt: row.expires_at, verificationToken: key }, 201);
}

export async function verifiedAccount(
  c: ScopedClient,
  bearer: string,
  input: unknown,
  domain: string
) {
  const write = domain === 'tickets/escalate';
  const purpose = purposes.safeParse(write ? 'tickets:escalate' : domain + ':read');
  if (!purpose.success) return fail('AGENT_ACCESS_DENIED', 403);
  const paged = domain === 'tickets' || domain === 'billing' || domain === 'payments';
  const parsed = z
    .strictObject({
      verificationToken: z.string(),
      page: paged ? z.number().int().min(1).max(10000).optional() : z.never().optional()
    })
    .safeParse(input);
  if (!parsed.success) return fail('AGENT_ACCESS_DENIED', 403);
  const verification = parsed.data.verificationToken;
  const offset = ((parsed.data.page ?? 1) - 1) * 20;
  if (
    !tokenFormat.test(bearer) ||
    typeof verification !== 'string' ||
    !tokenFormat.test(verification)
  )
    return fail('AGENT_ACCESS_DENIED', 403);
  const agent = (
    await c.query(
      'SELECT id FROM support_agents WHERE tenant_id=app_tenant_id() AND token_hash=$1 AND scope=$2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp()) FOR SHARE',
      [hashToken(bearer), purpose.data]
    )
  ).rows[0];
  if (!agent) return fail('AGENT_ACCESS_DENIED', 403);
  const grant = (
    await c.query(
      `UPDATE support_grants g SET consumed_at=clock_timestamp()
 FROM tenants t,tenant_memberships m,users u
 WHERE g.tenant_id=app_tenant_id() AND t.id=g.tenant_id AND t.status NOT IN ('suspended','cancelled','deleting')
 AND m.tenant_id=g.tenant_id AND m.user_id=g.granted_by AND m.role='client_owner' AND m.status='active'
 AND u.id=g.granted_by AND u.status='active'
 AND g.agent_id=$1 AND g.token_hash=$2 AND g.purpose=$3 AND g.expires_at>clock_timestamp()
 AND g.revoked_at IS NULL AND g.consumed_at IS NULL RETURNING g.id,g.granted_by,g.ticket_id`,
      [agent.id, hashToken(verification), purpose.data]
    )
  ).rows[0];
  if (!grant) return fail('AGENT_ACCESS_DENIED', 403);
  if (write) {
    // Never take a destination or free text from the agent. Consume stale grants too.
    const ticket = (
      await c.query(
        `SELECT t.status FROM support_tickets t JOIN support_grants g ON (g.tenant_id,g.ticket_id)=(t.tenant_id,t.id)
    WHERE t.tenant_id=app_tenant_id() AND g.id=$1 AND t.updated_at=g.ticket_revision AND t.status IN ('open','in_progress','waiting_for_customer') FOR UPDATE OF t`,
        [grant.id]
      )
    ).rows[0];
    if (!ticket) return fail('TICKET_CHANGED', 409);
    const result = await handleSupport(
      c,
      grant.granted_by,
      false,
      'POST',
      grant.ticket_id,
      new URLSearchParams(),
      {
        requestId: grant.id,
        message: 'Escalation requested by an external support agent with workspace owner approval.',
        expectedStatus: ticket.status,
        status: 'escalated'
      }
    );
    if (result.status !== 201) return fail('TICKET_CHANGED', 409);
    await record(c, grant.granted_by, 'support_agent.ticket_escalated', agent.id);
    return response({ ticketId: grant.ticket_id, status: 'escalated' }, 201);
  }
  await record(c, grant.granted_by, 'support_agent.' + domain + '_read', agent.id);
  if (domain === 'crm') {
    const aggregate =
      await c.query(`SELECT count(*) AS total,count(*) FILTER (WHERE status='new') AS "new",
count(*) FILTER (WHERE status='contacted') AS contacted,count(*) FILTER (WHERE status='qualified') AS qualified,
count(*) FILTER (WHERE status='closed') AS closed,
count(*) FILTER (WHERE status<>'closed' AND follow_up <= (now() AT TIME ZONE 'UTC')::date) AS due,
count(*) FILTER (WHERE EXISTS(SELECT 1 FROM prospect_demos d WHERE d.tenant_id=l.tenant_id AND d.lead_id=l.id AND d.converted_at IS NOT NULL)) AS converted
FROM leads l WHERE l.tenant_id=app_tenant_id()`);
    return response(aggregate.rows[0]);
  }
  if (domain === 'health') return response(await customerHealth(c));
  if (domain === 'usage') return response(await capacitySummary(c));
  if (paged) {
    const rows = (
      await c.query(
        domain === 'payments'
          ? `SELECT p.id,p.invoice_id,p.amount_cents,i.currency,p.created_at FROM payment_records p
        JOIN invoices i ON (i.tenant_id,i.id)=(p.tenant_id,p.invoice_id)
        WHERE p.tenant_id=app_tenant_id() ORDER BY p.created_at DESC,p.id DESC LIMIT 21 OFFSET $1`
          : domain === 'billing'
            ? `SELECT id,status,currency,amount_cents,paid_cents,credit_cents,outstanding_cents,due_at,paid_at,created_at
       FROM billing_balances WHERE tenant_id=app_tenant_id() ORDER BY created_at DESC,id DESC LIMIT 21 OFFSET $1`
            : `SELECT id,status,category,department,priority,created_at,updated_at
       FROM support_tickets WHERE tenant_id=app_tenant_id() ORDER BY created_at DESC,id DESC LIMIT 21 OFFSET $1`,
        [offset]
      )
    ).rows;
    return response({ items: rows.slice(0, 20), hasNext: rows.length > 20 });
  }
  return response(await workspaceSummary(c));
}
