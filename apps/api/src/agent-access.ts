import { randomBytes } from 'node:crypto';
import { hashToken } from '@rag/security';
import type { ScopedClient } from '@rag/database';
import { uuidPattern } from './admin-directory.js';
import { workspaceSummary } from './workspace-summary.js';
import type { ApiPrincipal } from './auth.js';

const response = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
const fail = (error: string, status: number) => response({ error }, status);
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
  input: unknown
) {
  const user = principal.userId;
  const data = (input ?? {}) as Record<string, unknown>;
  if (method === 'GET' && op === 'agents')
    return response(
      (
        await c.query(
          'SELECT id,name,scope,created_at,revoked_at FROM support_agents WHERE tenant_id=app_tenant_id() ORDER BY created_at DESC LIMIT 100'
        )
      ).rows
    );
  if (method !== 'POST') return fail('METHOD_NOT_ALLOWED', 405);
  if (op === 'agents') {
    if (!principal.isSuperAdmin) return fail('FORBIDDEN', 403);
    if (
      typeof data.name !== 'string' ||
      !data.name.trim() ||
      data.name.length > 100 ||
      data.name.includes('\0') ||
      (data.scope !== 'account:read' && data.scope !== 'knowledge:read')
    )
      return fail('INVALID_INPUT', 400);
    const key = secret();
    const row = (
      await c.query(
        'INSERT INTO support_agents(tenant_id,name,token_hash,scope) VALUES(app_tenant_id(),$1,$2,$3) RETURNING id',
        [data.name.trim(), hashToken(key), data.scope]
      )
    ).rows[0]!;
    await record(c, user, 'support_agent.created', row.id);
    return response({ id: row.id, credential: key }, 201);
  }
  if (op === 'revoke-grant') {
    if (typeof data.grantId !== 'string' || !uuidPattern.test(data.grantId))
      return fail('INVALID_INPUT', 400);
    const row = (
      await c.query(
        'UPDATE support_grants SET revoked_at=COALESCE(revoked_at,now()) WHERE tenant_id=app_tenant_id() AND granted_by=$1 AND id=$2 RETURNING agent_id',
        [user, data.grantId]
      )
    ).rows[0];
    if (!row) return fail('NOT_FOUND', 404);
    await record(c, user, 'support_grant.revoked', row.agent_id);
    return response({ revoked: true });
  }
  if (typeof data.agentId !== 'string' || !uuidPattern.test(data.agentId))
    return fail('INVALID_INPUT', 400);
  if (op === 'revoke-agent') {
    if (!principal.isSuperAdmin) return fail('FORBIDDEN', 403);
    const row = (
      await c.query(
        'UPDATE support_agents SET revoked_at=COALESCE(revoked_at,now()) WHERE tenant_id=app_tenant_id() AND id=$1 RETURNING id',
        [data.agentId]
      )
    ).rows[0];
    if (!row) return fail('NOT_FOUND', 404);
    await record(c, user, 'support_agent.revoked', row.id);
    return response({ revoked: true });
  }
  if (op !== 'grant' || data.purpose !== 'account:read' || data.consent !== true)
    return fail('INVALID_INPUT', 400);
  if (principal.memberships.get(tenant) !== 'client_owner') return fail('FORBIDDEN', 403);
  const key = secret();
  const row = (
    await c.query(
      "INSERT INTO support_grants(tenant_id,agent_id,granted_by,token_hash,purpose) SELECT tenant_id,id,$2,$3,'account:read' FROM support_agents WHERE tenant_id=app_tenant_id() AND id=$1 AND scope='account:read' AND revoked_at IS NULL RETURNING id,expires_at",
      [data.agentId, user, hashToken(key)]
    )
  ).rows[0];
  if (!row) return fail('NOT_FOUND', 404);
  await record(c, user, 'support_grant.issued', data.agentId);
  return response({ grantId: row.id, expiresAt: row.expires_at, verificationToken: key }, 201);
}

export async function verifiedAccount(c: ScopedClient, bearer: string, verification: unknown) {
  if (
    !tokenFormat.test(bearer) ||
    typeof verification !== 'string' ||
    !tokenFormat.test(verification)
  )
    return fail('AGENT_ACCESS_DENIED', 403);
  const agent = (
    await c.query(
      "SELECT id FROM support_agents WHERE tenant_id=app_tenant_id() AND token_hash=$1 AND scope='account:read' AND revoked_at IS NULL FOR SHARE",
      [hashToken(bearer)]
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
 AND g.agent_id=$1 AND g.token_hash=$2 AND g.purpose='account:read' AND g.expires_at>clock_timestamp()
 AND g.revoked_at IS NULL AND g.consumed_at IS NULL RETURNING g.granted_by`,
      [agent.id, hashToken(verification)]
    )
  ).rows[0];
  if (!grant) return fail('AGENT_ACCESS_DENIED', 403);
  await record(c, grant.granted_by, 'support_agent.account_read', agent.id);
  return response(await workspaceSummary(c));
}
