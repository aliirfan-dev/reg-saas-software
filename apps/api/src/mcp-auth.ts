import { createHash, randomBytes } from 'node:crypto';
import type { Database, ScopedClient, TenantScope } from '@rag/database';
import { hashToken } from '@rag/security';
import { validCsrf } from './security.js';
import type { AuthenticationService } from './auth.js';
import { z } from 'zod';

export const permissions = [
  'workspace:read',
  'agents:read',
  'knowledge:read',
  'memory:read',
  'memory:write',
  'workflows:read',
  'workflows:draft'
];
const callbacks: Record<string, string> = {
  'rag-claude': 'https://claude.ai/api/mcp/auth_callback',
  'rag-chatgpt': 'https://chatgpt.com/connector_platform_oauth_redirect',
  'rag-local': 'http://127.0.0.1:8765/callback'
};
function clientId(uri: string) {
  return (
    Object.keys(callbacks).find((k) => callbacks[k] === uri) ??
    (/^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/.test(uri)
      ? 'rag-chatgpt-' + hashToken(uri).slice(0, 24)
      : null)
  );
}
const reply = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }
  });
const fail = (error = 'invalid_request') => reply({ error }, 400);
const pkce = (v: string) => createHash('sha256').update(v).digest('base64url');
const issue = (s: TenantScope, id: string) =>
  [s.tenantId, s.userId, id, randomBytes(32).toString('base64url')].join('.');
function parse(raw: string) {
  const parts = z
    .tuple([z.uuid(), z.uuid(), z.uuid(), z.string().regex(/^[\w-]{43}$/)])
    .safeParse(raw.split('.'));
  if (!parts.success) return;
  const [tenantId, userId, id] = parts.data;
  return { scope: { tenantId, userId }, id, hash: hashToken(raw) };
}
export const ownerCheck = `EXISTS(SELECT 1 FROM tenant_memberships m JOIN users u ON u.id=m.user_id JOIN tenants t ON t.id=m.tenant_id WHERE m.tenant_id=app_tenant_id() AND m.user_id=app_user_id() AND m.role='client_owner' AND m.status='active' AND t.status IN('active','trial') AND u.status='active')`;
export async function record(c: ScopedClient, id: string, action: string) {
  await c.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),$1,'mcp_connection',$2)",
    ['mcp.' + action, id]
  );
}
export async function manageMcp(
  c: ScopedClient,
  scope: TenantScope,
  op: string,
  body: unknown,
  api: string
) {
  if (op === 'list')
    return reply({
      permissions,
      resource: api + '/mcp',
      connections: (
        await c.query(
          `SELECT id,client_id,scopes,created_at,expires_at,access_until,revoked_at,last_seen,last_tool,code_until,code_hash IS NOT NULL AS pending FROM mcp_connections WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() ORDER BY revoked_at NULLS FIRST,created_at DESC`
        )
      ).rows
    });
  if (op === 'revoke') {
    const input = z.object({ id: z.uuid() }).safeParse(body);
    if (!input.success) return fail();
    const result = await c.query(
      'UPDATE mcp_connections SET revoked_at=now() WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND id=$1 AND revoked_at IS NULL RETURNING id',
      [input.data.id]
    );
    if (result.rows.length) {
      await record(c, input.data.id, 'revoked');
      return reply({ revoked: true });
    }
    const existing = await c.query(
      'SELECT id FROM mcp_connections WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND id=$1 AND revoked_at IS NOT NULL',
      [input.data.id]
    );
    if (!existing.rows.length) return reply({ error: 'NOT_FOUND' }, 404);
    return reply({ revoked: true });
  }
  const v = z
    .object({
      client_id: z.string(),
      redirect_uri: z.string(),
      resource: z.literal(api + '/mcp'),
      response_type: z.literal('code'),
      code_challenge_method: z.literal('S256'),
      code_challenge: z.string().regex(/^[\w-]{43}$/),
      state: z.string().min(1).max(2048),
      scope: z.string().max(500).optional(),
      granted: z.array(z.enum(permissions)).min(1).max(permissions.length)
    })
    .safeParse(body);
  if (!v.success) return fail();
  const a = v.data;
  if (
    clientId(a.redirect_uri) !== a.client_id ||
    a.granted.some((x) => !permissions.includes(x) || (a.scope && !a.scope.split(' ').includes(x)))
  )
    return fail();
  const id = crypto.randomUUID(),
    code = issue(scope, id);
  await c.query(
    'INSERT INTO mcp_connections(tenant_id,user_id,id,client_id,redirect_uri,resource,scopes,challenge,code_hash) VALUES(app_tenant_id(),app_user_id(),$1,$2,$3,$4,$5,$6,$7)',
    [id, a.client_id, a.redirect_uri, a.resource, a.granted, a.code_challenge, hashToken(code)]
  );
  await record(c, id, 'authorized');
  const dest = new URL(a.redirect_uri);
  dest.search = new URLSearchParams({ state: a.state, code, iss: api }).toString();
  return reply({ redirect: dest.href });
}
const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!
  );
function cookie(r: Request, name: string) {
  return r.headers.get('cookie')?.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1] ?? null;
}
async function authorizeMcp(
  r: Request,
  db: Database,
  auth: AuthenticationService,
  api: string,
  app: string
) {
  if (r.method !== 'GET' && r.method !== 'POST') return reply({ error: 'invalid_request' }, 405);
  const u = new URL(r.url),
    raw = u.searchParams,
    form = r.method === 'POST' ? new URLSearchParams(await r.text()) : null;
  if (new Set(raw.keys()).size !== raw.size || (form && new Set(form.keys()).size !== form.size))
    return fail();
  const schema = z.object({
    response_type: z.literal('code'),
    client_id: z.string().min(1).max(512),
    redirect_uri: z.string().max(1024),
    resource: z.literal(api + '/mcp'),
    code_challenge_method: z.literal('S256'),
    code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    state: z.string().min(1).max(512),
    scope: z.string().max(500).optional()
  });
  const p = schema.safeParse(Object.fromEntries(raw));
  if (!p.success) return fail();
  const a = p.data,
    registered = clientId(a.redirect_uri);
  if (registered !== a.client_id) return fail('invalid_request');
  const requested = (a.scope ?? 'workspace:read').split(' ');
  if (
    new Set(requested).size !== requested.length ||
    requested.some((x) => !permissions.includes(x))
  )
    return fail('invalid_scope');
  const principal = await auth.principal(cookie(r, 'session') ?? '');
  if (!principal) {
    const login = new URL('/login', app);
    login.searchParams.set('next', '/api/mcp/oauth/authorize?' + u.searchParams.toString());
    return Response.redirect(login, 303);
  }
  if (r.method === 'GET') {
    const csrf = cookie(r, 'csrf');
    if (!csrf) return reply({ error: 'csrf_required' }, 403);
    const tenants = [];
    for (const [tenantId, role] of principal.memberships) {
      if (role !== 'client_owner') continue;
      const v = await db.withTenantScope(
        { tenantId, userId: principal.userId },
        async (c) =>
          (
            await c.query(
              "SELECT name FROM tenants WHERE id=app_tenant_id() AND status IN('active','trial')"
            )
          ).rows[0]
      );
      if (v) tenants.push({ id: tenantId, name: v.name });
    }
    if (!tenants.length) return reply({ error: 'owner_workspace_required' }, 403);
    const action = '/api/mcp/oauth/authorize?' + raw.toString();
    const clientName =
      registered === 'rag-chatgpt' || registered.startsWith('rag-chatgpt-')
        ? 'ChatGPT'
        : registered === 'rag-claude'
          ? 'Claude'
          : 'MCP client';
    const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Authorize MCP connection</title><main><h1>Connect ${escapeHtml(clientName)}</h1><p>Client: <code>${escapeHtml(a.client_id)}</code></p><p>Choose a workspace. Review every permission before continuing.</p><form method="post" action="${escapeHtml(action)}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label>Workspace<select required name="tenant_id">${tenants.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`).join('')}</select></label><ul>${requested.map((x) => `<li>${escapeHtml(x)} (${x.endsWith(':read') ? 'read' : 'write or execution'})</li>`).join('')}</ul><button name="decision" value="approve">Approve access</button><button name="decision" value="deny">Deny</button></form></main><style>body{font:16px system-ui;background:#090b09;color:#f5f7f4;padding:clamp(20px,8vw,80px)}main{max-width:650px;margin:auto;border:1px solid #34503a;border-radius:18px;padding:32px;background:#111713}select,button{padding:12px;margin:8px;background:#b5ff36;color:#10150b;border:0;border-radius:8px}li{margin:12px}</style>`;
    return new Response(html, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // The form action is a fixed relative BFF path; the API separately enforces Origin and
        // double-submit CSRF. A form-action source can bind to the upstream API origin behind a
        // proxy and block the legitimate console POST, so this isolated page loads no scripts.
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'`,
        'x-content-type-options': 'nosniff'
      }
    });
  }
  if (
    r.method !== 'POST' ||
    r.headers.get('origin') !== app ||
    !form ||
    !validCsrf(cookie(r, 'csrf'), form.get('csrf'))
  )
    return reply({ error: 'access_denied' }, 403);
  const tenantId = form?.get('tenant_id') ?? '',
    decision = form?.get('decision');
  if (
    principal.memberships.get(tenantId) !== 'client_owner' ||
    !['approve', 'deny'].includes(decision ?? '')
  )
    return reply({ error: 'access_denied' }, 403);
  const redirect = new URL(a.redirect_uri);
  if (decision === 'deny') {
    redirect.search = new URLSearchParams({
      error: 'access_denied',
      state: a.state,
      iss: api
    }).toString();
    return Response.redirect(redirect, 303);
  }
  const code = issue({ tenantId, userId: principal.userId }, crypto.randomUUID()),
    id = code.split('.')[2]!;
  return db.withTenantScope({ tenantId, userId: principal.userId }, async (c) => {
    const owner = await c.query(
      "SELECT 1 FROM tenant_memberships m JOIN users u ON u.id=m.user_id JOIN tenants t ON t.id=m.tenant_id WHERE m.tenant_id=app_tenant_id() AND m.user_id=app_user_id() AND m.role='client_owner' AND m.status='active' AND u.status='active' AND t.status IN('active','trial') FOR UPDATE"
    );
    if (!owner.rows.length) return reply({ error: 'access_denied' }, 403);
    await c.query(
      "INSERT INTO mcp_connections(tenant_id,user_id,id,client_id,redirect_uri,resource,scopes,challenge,code_hash,code_until) VALUES(app_tenant_id(),app_user_id(),$1,$2,$3,$4,$5,$6,$7,now()+interval '2 minutes')",
      [id, registered, a.redirect_uri, a.resource, requested, a.code_challenge, hashToken(code)]
    );
    await record(c, id, 'authorized');
    redirect.search = new URLSearchParams({ code, state: a.state, iss: api }).toString();
    return Response.redirect(redirect, 303);
  });
}
export async function oauth(
  r: Request,
  db: Database,
  api: string,
  app: string,
  auth: AuthenticationService
) {
  const path = new URL(r.url).pathname,
    resource = api + '/mcp';
  if (
    r.method === 'GET' &&
    ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'].includes(
      path
    )
  )
    return reply({
      resource,
      authorization_servers: [api],
      scopes_supported: permissions,
      bearer_methods_supported: ['header']
    });
  if (r.method === 'GET' && path === '/.well-known/oauth-authorization-server')
    return reply({
      issuer: api,
      authorization_endpoint: app + '/api/mcp/oauth/authorize',
      token_endpoint: api + '/oauth/token',
      registration_endpoint: api + '/oauth/register',
      revocation_endpoint: api + '/oauth/revoke',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
      scopes_supported: permissions
    });
  if (path === '/oauth/authorize') return authorizeMcp(r, db, auth, api, app);
  if (r.method !== 'POST') return reply({ error: 'invalid_request' }, 405);
  const raw = await r.text();
  if (raw.length > 16384) return fail();
  if (path === '/oauth/register') {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return fail();
    }
    const input = z
      .object({
        redirect_uris: z.tuple([z.string()]),
        token_endpoint_auth_method: z.literal('none').optional()
      })
      .safeParse(payload);
    if (!input.success) return fail('invalid_client_metadata');
    const client_id = clientId(input.data.redirect_uris[0]);
    if (!client_id) return fail('invalid_redirect_uri');
    return reply(
      {
        client_id,
        redirect_uris: input.data.redirect_uris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code']
      },
      201
    );
  }
  if (!r.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded'))
    return fail();
  const fields = new URLSearchParams(raw);
  if (new Set(fields.keys()).size !== fields.size) return fail();
  const a = Object.fromEntries(fields),
    revoke = path === '/oauth/revoke',
    refresh = a.grant_type === 'refresh_token';
  if (
    !revoke &&
    ((!refresh && a.grant_type !== 'authorization_code') || a.resource !== resource || !a.client_id)
  )
    return fail();
  const tok = parse((revoke ? a.token : refresh ? a.refresh_token : a.code) ?? '');
  if (!tok) return revoke ? reply({}) : fail('invalid_grant');
  const { id, scope, hash } = tok;
  return db.withTenantScope(scope, async (c) => {
    const row = (
      await c.query(
        `SELECT *,code_until>now() AS fresh FROM mcp_connections WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND id=$1 AND resource=$2 AND expires_at>now() AND revoked_at IS NULL AND ${ownerCheck} FOR UPDATE`,
        [id, resource]
      )
    ).rows[0];
    if (revoke) {
      if (row && [row.access_hash, row.refresh_hash].includes(hash)) {
        await c.query(
          'UPDATE mcp_connections SET revoked_at=now() WHERE id=$1 AND tenant_id=app_tenant_id()',
          [id]
        );
        await record(c, id, 'revoked');
      }
      return reply({});
    }
    if (!row || a.client_id !== row.client_id) return fail('invalid_grant');
    if (refresh) {
      if (hash !== row.refresh_hash) {
        const reused = await c.query(
          'SELECT 1 FROM mcp_rotations WHERE tenant_id=app_tenant_id() AND connection_id=$1 AND consumed_hash=$2',
          [id, hash]
        );
        if (reused.rows.length) {
          await c.query(
            'UPDATE mcp_connections SET revoked_at=now() WHERE tenant_id=app_tenant_id() AND id=$1',
            [id]
          );
          await record(c, id, 'refresh_reuse');
        }
        return fail('invalid_grant');
      }
      if (a.scope && a.scope !== row.scopes.join(' ')) return fail('invalid_scope');
      await c.query('INSERT INTO mcp_rotations VALUES(app_tenant_id(),app_user_id(),$1,$2,now())', [
        id,
        hash
      ]);
    } else if (
      !row.fresh ||
      hash !== row.code_hash ||
      row.redirect_uri !== a.redirect_uri ||
      !/^[A-Za-z0-9._~-]{43,128}$/.test(a.code_verifier ?? '') ||
      pkce(a.code_verifier!) !== row.challenge
    )
      return fail('invalid_grant');
    const access_token = issue(scope, id),
      refresh_token = issue(scope, id);
    await c.query(
      "UPDATE mcp_connections SET code_hash=NULL,access_hash=$2,access_until=now()+interval '10 minutes',refresh_hash=$3 WHERE id=$1 AND tenant_id=app_tenant_id()",
      [id, hashToken(access_token), hashToken(refresh_token)]
    );
    await record(c, id, refresh ? 'refreshed' : 'connected');
    return reply({
      access_token,
      refresh_token,
      token_type: 'Bearer',
      expires_in: 600,
      scope: row.scopes.join(' ')
    });
  });
}
export async function authenticateMcp(r: Request, db: Database, api: string) {
  const token = parse(r.headers.get('authorization')?.match(/^Bearer ([^ ]+)$/i)?.[1] ?? '');
  if (!token) return;
  const { scope, id, hash } = token;
  const row = await db.withTenantScope(
    scope,
    async (c) =>
      (
        await c.query<{ scopes: string[] }>(
          `UPDATE mcp_connections SET last_seen=now() WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND id=$1 AND access_hash=$2 AND resource=$3 AND revoked_at IS NULL AND expires_at>now() AND access_until>now() AND ${ownerCheck} RETURNING scopes`,
          [id, hash, api + '/mcp']
        )
      ).rows[0]
  );
  if (row) return { scope, id, hash, scopes: row.scopes };
}
