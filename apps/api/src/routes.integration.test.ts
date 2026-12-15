import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, type Database } from '@rag/database';
import { hashPassword, hashToken, encryptCredential } from '@rag/security';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ProviderRegistry } from '@rag/rag';
import { verifyDelivery } from '../../../packages/webhook-receiver/verify-delivery.js';
import { webhookMetrics } from './operations.js';
import { consumeEvent, deliverOne } from './event-delivery.js';
import { workflows } from './workflows.js';
import { forActiveTenants, tickTenant } from './workflow-runtime.js';
import { handleDemos } from './prospect-demos.js';
import { RagService } from './rag-service.js';
import { AuthenticationService } from './auth.js';
import { DevelopmentMailAdapter, MembershipService } from './memberships.js';
import { handleApiRequest } from './routes.js';
import { authenticateMcp, oauth } from './mcp-auth.js';
import { PostgresRateLimiter } from './security.js';
const url = process.env.DATABASE_URL;
const live = url ? describe : describe.skip;
let db: Database;
let handler: (r: Request) => Promise<Response>;
let mail: DevelopmentMailAdapter;
const tenant = '12121212-1212-4121-8121-121212121212',
  other = '13131313-1313-4131-8131-131313131313',
  owner = '14141414-1414-4141-8141-141414141414',
  publicBot = '15151515-1515-4151-8151-151515151515',
  publicId = '16161616-1616-4161-8161-161616161616';
const request = (path: string, init: RequestInit = {}) =>
  new Request(`https://app.example.test${path}`, init);
async function waitForStableRateLimitWindow() {
  const result = await db.query<{ seconds: number }>(
    `SELECT EXTRACT(EPOCH FROM (date_trunc('minute', clock_timestamp()) + interval '1 minute' - clock_timestamp()))::float8 AS seconds`
  );
  const seconds = result.rows[0]?.seconds ?? 0;
  if (seconds < 3)
    await new Promise((resolve) => setTimeout(resolve, Math.ceil(seconds + 1) * 1000));
}
live('HTTP security integration', () => {
  beforeAll(async () => {
    db = createDatabase(url!);
    await db.query(
      "INSERT INTO tenants (id,name,slug) VALUES ($1,'HTTP','http-test'),($2,'Other','other-test') ON CONFLICT DO NOTHING",
      [tenant, other]
    );
    await db.query(
      "INSERT INTO users (id,email,password_hash,status) VALUES ($1,$2,$3,'active') ON CONFLICT (id) DO UPDATE SET password_hash=EXCLUDED.password_hash,status='active'",
      [owner, 'http-owner@example.invalid', await hashPassword('HTTP secure password')]
    );
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      Promise.all([
        c.query(
          "INSERT INTO tenant_memberships (tenant_id,user_id,role,status) VALUES (app_tenant_id(),$1,'client_owner','active') ON CONFLICT DO NOTHING",
          [owner]
        ),
        c.query(
          "INSERT INTO chatbots (id,tenant_id,public_id,name,is_active,allowed_domains) VALUES ($1,app_tenant_id(),$2,'Public HTTP Bot',true,$3) ON CONFLICT (id) DO UPDATE SET is_active=true,allowed_domains=EXCLUDED.allowed_domains",
          [publicBot, publicId, JSON.stringify(['https://customer.example'])]
        )
      ])
    );
    mail = new DevelopmentMailAdapter();
    const auth = new AuthenticationService(db);
    const memberships = new MembershipService(db);
    const limiter = new PostgresRateLimiter(db);
    handler = (r) =>
      handleApiRequest(r, {
        auth,
        memberships,
        limiter,
        mail,
        database: db,
        config: {
          NODE_ENV: 'production',
          APP_BASE_URL: 'https://trusted.example.test',
          API_BASE_URL: 'https://api.example.test'
        }
      });
  });
  afterAll(async () => db.close());
  it('authorizes an MCP client only after owner consent, exchanges PKCE once, reads scoped tools and revokes access', async () => {
    const auth = new AuthenticationService(db);
    const session = (await auth.login('http-owner@example.invalid', 'HTTP secure password'))!;
    const verifier = crypto.randomUUID() + crypto.randomUUID().slice(0, 8);
    const challenge = Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
    ).toString('base64url');
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: 'rag-local',
      redirect_uri: 'http://127.0.0.1:8765/callback',
      resource: 'https://api.example.test/mcp',
      code_challenge_method: 'S256',
      code_challenge: challenge,
      state: 'state-test',
      scope: 'workspace:read agents:read memory:read memory:write'
    });
    const cookies = `session=${session!.token}; csrf=mcp-test`;
    const loginRequired = await handler(request('/oauth/authorize?' + query));
    expect(loginRequired.status).toBe(303);
    const loginUrl = new URL(loginRequired.headers.get('location')!);
    expect(loginUrl.pathname).toBe('/login');
    expect(loginUrl.searchParams.get('next')).toBe('/api/mcp/oauth/authorize?' + query);
    expect(
      (await handler(request('/v1/tenants/' + other + '/mcp', { headers: { cookie: cookies } })))
        .status
    ).toBe(403);
    const begin = await handler(
      request('/oauth/authorize?' + query, { headers: { cookie: cookies } })
    );
    expect(begin.status).toBe(200);
    const html = await begin.text();
    expect(html).toContain('Approve access');
    expect(html).toContain('workspace:read');
    expect(html).toContain('Client:');
    expect(html).toContain('action="/api/mcp/oauth/authorize?');
    expect(begin.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(begin.headers.get('content-security-policy')).not.toContain('form-action');
    const hostileForm = new URLSearchParams();
    hostileForm.set('csrf', 'mcp-test');
    hostileForm.set('tenant_id', tenant);
    hostileForm.set('decision', 'approve');
    const denied = await handler(
      request('/oauth/authorize?' + query, {
        method: 'POST',
        headers: {
          cookie: cookies,
          origin: 'https://evil.example',
          'content-type': 'application/x-www-form-urlencoded'
        },
        body: hostileForm
      })
    );
    expect(denied.status).toBe(403);
    const form = new URLSearchParams();
    form.set('csrf', 'mcp-test');
    form.set('tenant_id', tenant);
    form.set('decision', 'deny');
    const deniedByOwner = await handler(
      request('/oauth/authorize?' + query, {
        method: 'POST',
        headers: {
          cookie: cookies,
          origin: 'https://trusted.example.test',
          'content-type': 'application/x-www-form-urlencoded'
        },
        body: form
      })
    );
    expect(deniedByOwner.status).toBe(303);
    const deniedLocation = new URL(deniedByOwner.headers.get('location')!);
    expect(deniedLocation.searchParams.get('error')).toBe('access_denied');
    expect(deniedLocation.searchParams.get('iss')).toBe('https://api.example.test');
    form.set('decision', 'approve');
    const approved = await handler(
      request('/oauth/authorize?' + query, {
        method: 'POST',
        headers: {
          cookie: cookies,
          origin: 'https://trusted.example.test',
          'content-type': 'application/x-www-form-urlencoded'
        },
        body: form
      })
    );
    expect(approved.status).toBe(303);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
    const tokenBody = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: 'rag-local',
      code,
      redirect_uri: 'http://127.0.0.1:8765/callback',
      code_verifier: verifier,
      resource: 'https://api.example.test/mcp'
    });
    const invalidPkce = new URLSearchParams(tokenBody);
    invalidPkce.set('code_verifier', 'incorrect-verifier-with-at-least-43-characters-0000');
    expect(
      (
        await handler(
          request('/oauth/token', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: invalidPkce
          })
        )
      ).status
    ).toBe(400);
    const tokenResponse = await handler(
      request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: tokenBody
      })
    );
    expect(tokenResponse.status).toBe(200);
    const tokens = await tokenResponse.json();
    expect(
      await authenticateMcp(
        request('/mcp', { headers: { authorization: 'Bearer ' + tokens.access_token } }),
        db,
        'https://wrong-resource.example'
      )
    ).toBeUndefined();
    expect(
      (
        await handler(
          request('/oauth/token', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: tokenBody
          })
        )
      ).status
    ).toBe(400);
    const anonymousInit = await handler(
      request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'anonymous', version: '1' }
          }
        })
      })
    );
    expect(anonymousInit.status).toBe(200);
    const anonymousToolCall = await handler(
      request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 14,
          method: 'tools/call',
          params: { name: 'workspace_overview', arguments: {} }
        })
      })
    );
    expect(JSON.stringify(await anonymousToolCall.json())).toContain('mcp/www_authenticate');
    const malformed = await handler(
      request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        },
        body: '{broken json'
      })
    );
    expect(malformed.status).toBe(400);
    const rpc = (method: string, params: unknown, id = 1) =>
      handler(
        request('/mcp', {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + tokens.access_token,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream'
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
        })
      );
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1' }
    });
    expect(init.status).toBe(200);
    const tools = await rpc('tools/list', {});
    const toolList = JSON.stringify(await tools.json());
    expect(toolList).toContain('workspace_overview');
    expect(toolList).toContain('memory_create');
    expect(toolList).toContain('memory_delete');
    expect(toolList).toContain('securitySchemes');
    const insufficient = await rpc(
      'tools/call',
      {
        name: 'create_workflow_draft',
        arguments: { name: 'Must not write', trigger: 'manual', steps: [{ type: 'message' }] }
      },
      7
    );
    expect(JSON.stringify(await insufficient.json())).toContain('mcp/www_authenticate');
    const mismatchedTenantToken = tokens.access_token.replace(tenant, other);
    const wrongTenant = await handler(
      request('/mcp', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + mismatchedTenantToken,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: { name: 'workspace_overview', arguments: {} }
        })
      })
    );
    expect(wrongTenant.status).toBe(200);
    expect(JSON.stringify(await wrongTenant.json())).toContain('mcp/www_authenticate');
    expect(
      JSON.stringify(
        await (await rpc('tools/call', { name: 'workspace_overview', arguments: {} })).json()
      )
    ).toContain('HTTP');
    const mcpMemory = {
      scope: 'user',
      chatbotId: publicBot,
      title: 'MCP consent memory',
      content: 'The owner requested workspace release summaries.',
      expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
      consent: true
    };
    const memoryCreated = await rpc('tools/call', {
      name: 'memory_create',
      arguments: mcpMemory
    });
    expect(JSON.stringify(await memoryCreated.json())).toContain('MCP consent memory');
    const mcpMemoryId = await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
      const result = await c.query<{ id: string }>(
        "SELECT id FROM agent_memories WHERE tenant_id=app_tenant_id() AND title='MCP consent memory' AND owner_user_id=app_user_id()"
      );
      return result.rows[0]!.id;
    });
    const memoryListed = await rpc('tools/call', { name: 'memory_list', arguments: {} });
    expect(JSON.stringify(await memoryListed.json())).toContain('MCP consent memory');
    const memoryUpdated = await rpc('tools/call', {
      name: 'memory_update',
      arguments: {
        ...mcpMemory,
        id: mcpMemoryId,
        content: 'The owner requested concise release summaries.'
      }
    });
    expect(JSON.stringify(await memoryUpdated.json())).toContain('concise release summaries');
    const memoryDeleted = await rpc('tools/call', {
      name: 'memory_delete',
      arguments: { id: mcpMemoryId }
    });
    expect(JSON.stringify(await memoryDeleted.json())).toContain('deleted');
    const grant = await handler(
      request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'rag-local',
          refresh_token: tokens.refresh_token,
          resource: 'https://api.example.test/mcp'
        })
      })
    );
    expect(grant.status).toBe(200);
    const rotated = await grant.json();
    expect(
      (
        await handler(
          request('/oauth/token', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              grant_type: 'refresh_token',
              client_id: 'rag-local',
              refresh_token: tokens.refresh_token,
              resource: 'https://api.example.test/mcp'
            })
          })
        )
      ).status
    ).toBe(400);
    const connectionId = tokens.access_token.split('.')[2]!;
    const existing = await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        'SELECT id FROM mcp_connections WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND id=$1',
        [connectionId]
      )
    );
    expect(existing.rows).toHaveLength(1);
    const revoked = await handler(
      request('/v1/tenants/' + tenant + '/mcp/revoke', {
        method: 'POST',
        headers: {
          cookie: cookies,
          'x-csrf-token': 'mcp-test',
          'content-type': 'application/json'
        },
        body: JSON.stringify({ id: connectionId })
      })
    );
    expect(revoked.status, await revoked.clone().text()).toBe(200);
    expect(
      await (
        await handler(
          request('/mcp', {
            method: 'POST',
            headers: {
              authorization: 'Bearer ' + rotated.access_token,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream'
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: { name: 'workspace_overview', arguments: {} }
            })
          })
        )
      ).json()
    ).toHaveProperty('result._meta.mcp/www_authenticate');
  });
  it('creates one paused MCP workflow across retries and restricts execution metadata by scope', async () => {
    const auth = new AuthenticationService(db);
    const session = (await auth.register(
      crypto.randomUUID() + '@example.invalid',
      crypto.randomUUID(),
      'MCP owner'
    ))!;
    const p = (await auth.principal(session.token))!;
    const workspace = [...p.memberships.keys()][0]!,
      scope = { tenantId: workspace, userId: p.userId };
    const connection = async (permission: string) => {
      const id = crypto.randomUUID(),
        access = [workspace, p.userId, id, randomBytes(32).toString('base64url')].join('.');
      await db.withTenantScope(scope, (c) =>
        c.query(
          "INSERT INTO mcp_connections(id,tenant_id,user_id,client_id,redirect_uri,resource,scopes,challenge,access_hash,access_until) VALUES($1,app_tenant_id(),app_user_id(),'rag-local','http://127.0.0.1:8765/callback','https://api.example.test/mcp',$2,$3,$4,now()+interval '5 minutes')",
          [id, [permission], randomBytes(32).toString('base64url'), hashToken(access)]
        )
      );
      return async (method: string, params: unknown) => {
        const r = await handler(
          request('/mcp', {
            method: 'POST',
            headers: {
              authorization: 'Bearer ' + access,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream'
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
          })
        );
        expect(r.status).toBe(200);
        return (await r.json()).result;
      };
    };
    const read = await connection('workflows:read'),
      write = await connection('workflows:draft');
    const resource = await read('resources/read', { uri: 'rag://workflows/steps/v1' });
    const schema = JSON.parse(resource.contents[0].text);
    expect(JSON.stringify(schema)).toContain('signal');
    expect(JSON.stringify(schema)).toContain('approval');
    const draft = {
      name: 'Secure event',
      trigger: 'manual',
      requestId: crypto.randomUUID(),
      steps: [{ kind: 'approval' }, { kind: 'signal' }, { kind: 'finish' }]
    };
    const submit = (args: object = draft, call = write) =>
      call('tools/call', { name: 'create_workflow_draft', arguments: args });
    expect((await submit(draft, read)).isError).toBe(true);
    const [a, b] = await Promise.all([submit(), submit()]);
    expect(a.isError).toBe(false);
    expect(a.structuredContent.id).toBeTruthy();
    expect(a.structuredContent).toEqual(b.structuredContent);
    const id = a.structuredContent.id;
    const conflict = await submit({ ...draft, name: 'Different' });
    expect(conflict.isError).toBe(true);
    expect(conflict.structuredContent.error).toBe('WORKFLOW_CONFLICT');
    expect(
      (
        await submit({
          ...draft,
          requestId: crypto.randomUUID(),
          steps: [{ kind: 'signal', endpoint: 'https://example.com' }, { kind: 'finish' }]
        })
      ).isError
    ).toBe(true);
    const catalogue = (call = read) =>
      call('tools/call', { name: 'workflow_catalogue', arguments: {} });
    expect((await catalogue(write)).isError).toBe(true);
    expect((await catalogue()).structuredContent.result).toEqual([
      expect.objectContaining({ id, state: 'paused', last_state: null })
    ]);
    await workflows(db, scope, 'manage', { id, action: 'active' });
    await workflows(db, scope, 'run', {
      id,
      requestId: crypto.randomUUID(),
      question: 'PRIVATE INPUT'
    });
    const list = await catalogue();
    expect(list.structuredContent.result[0]).toMatchObject({
      id,
      last_state: 'queued',
      last_revision: 1
    });
    expect(JSON.stringify(list)).not.toContain('PRIVATE INPUT');
    expect(
      (
        await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
          c.query('SELECT request_id FROM mcp_drafts WHERE request_id=$1', [draft.requestId])
        )
      ).rows
    ).toHaveLength(0);
    await db.withTenantScope(scope, (c) =>
      c.query('UPDATE mcp_connections SET revoked_at=now() WHERE tenant_id=app_tenant_id()')
    );
    expect((await submit()).isError).toBe(true);
  });
  it('rechecks owner membership inside the authorization transaction before issuing a code', async () => {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: 'rag-local',
      redirect_uri: 'http://127.0.0.1:8765/callback',
      resource: 'https://api.example.test/mcp',
      code_challenge_method: 'S256',
      code_challenge: 'a'.repeat(43),
      state: 'stale-owner-state',
      scope: 'workspace:read'
    });
    const form = new URLSearchParams({
      csrf: 'stale-owner-csrf',
      tenant_id: tenant,
      decision: 'approve'
    });
    const staleAuth = {
      principal: async () => ({ userId: owner, memberships: new Map([[tenant, 'client_owner']]) })
    } as unknown as AuthenticationService;
    const pendingBefore = await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM mcp_connections WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND client_id='rag-local' AND code_hash IS NOT NULL"
      )
    );
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        "UPDATE tenant_memberships SET status='suspended' WHERE tenant_id=app_tenant_id() AND user_id=app_user_id()"
      )
    );
    try {
      const response = await oauth(
        request('/oauth/authorize?' + query, {
          method: 'POST',
          headers: {
            cookie: 'session=stale-session; csrf=stale-owner-csrf',
            origin: 'https://trusted.example.test',
            'content-type': 'application/x-www-form-urlencoded'
          },
          body: form.toString()
        }),
        db,
        'https://api.example.test',
        'https://trusted.example.test',
        staleAuth
      );
      expect(response.status).toBe(403);
      const pendingAfter = await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
        c.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM mcp_connections WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND client_id='rag-local' AND code_hash IS NOT NULL"
        )
      );
      expect(pendingAfter.rows[0]?.count).toBe(pendingBefore.rows[0]?.count);
    } finally {
      await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
        c.query(
          "UPDATE tenant_memberships SET status='active' WHERE tenant_id=app_tenant_id() AND user_id=app_user_id()"
        )
      );
    }
  });
  it('rate limits OAuth endpoint requests', async () => {
    const forwarded = 'mcp-oauth-rate-' + crypto.randomUUID();
    let last: Response | undefined;
    for (let i = 0; i < 121; i++) {
      last = await handler(
        request('/oauth/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': forwarded },
          body: '{}'
        })
      );
      if (i < 120) expect(last.status).toBe(400);
    }
    expect(last?.status).toBe(429);
    expect(last?.headers.get('retry-after')).toBe('60');
  });
  it('rate limits MCP transport requests', async () => {
    await waitForStableRateLimitWindow();
    const forwarded = 'mcp-rate-' + crypto.randomUUID();
    let last: Response | undefined;
    for (let i = 0; i < 61; i++) {
      last = await handler(
        request('/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'x-forwarded-for': forwarded
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: i,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'rate-test', version: '1' }
            }
          })
        })
      );
      if (i < 60) expect(last.status).toBe(200);
    }
    expect(last?.status).toBe(429);
    expect(await last?.json()).toEqual({ error: 'RATE_LIMITED' });
  });

  it('rate limits MCP transport requests', async () => {
    await waitForStableRateLimitWindow();
    const forwarded = 'mcp-rate-' + crypto.randomUUID();
    let last: Response | undefined;
    for (let i = 0; i < 61; i++) {
      last = await handler(
        request('/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'x-forwarded-for': forwarded
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: i,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'rate-test', version: '1' }
            }
          })
        })
      );
      if (i < 60) expect(last.status).toBe(200);
    }
    expect(last?.status).toBe(429);
    expect(await last?.json()).toEqual({ error: 'RATE_LIMITED' });
  });

  it('continues a scheduled pass beyond one tenant failure and across page boundaries', async () => {
    const group = crypto.randomUUID();
    const ids = await db.query<{ id: string; status: string }>(
      "INSERT INTO tenants(name,slug,status) SELECT 'Scheduler test', $1::text||i::text, CASE WHEN i=102 THEN 'suspended'::tenant_status WHEN i=101 THEN 'trial'::tenant_status ELSE 'active'::tenant_status END FROM generate_series(1,102) i RETURNING id,status",
      [group]
    );
    try {
      const all = new Set(ids.rows.map((r) => r.id));
      const seen: string[] = [];
      const pass = await forActiveTenants(db, async (id) => {
        if (!all.has(id)) return;
        seen.push(id);
        if (seen.length === 1) throw Error('private failure details');
      });
      expect(pass.failed).toBe(1);
      expect(pass.processed).toBeGreaterThanOrEqual(100);
      expect(JSON.stringify(pass)).not.toContain('private');
      expect(seen).toEqual(
        ids.rows
          .filter((row) => row.status !== 'suspended')
          .map((x) => x.id)
          .sort()
      );
    } finally {
      await db.query("DELETE FROM tenants WHERE id=ANY($1::uuid[]) AND name='Scheduler test'", [
        ids.rows.map((x) => x.id)
      ]);
    }
  });
  it('queues only approved run identifiers once and fails closed without subscribers', async () => {
    const auth = new AuthenticationService(db);
    const session = (await auth.register(
      crypto.randomUUID() + '@example.invalid',
      crypto.randomUUID(),
      'Hook owner'
    ))!;
    const p = (await auth.principal(session.token))!,
      workspace = [...p.memberships.keys()][0]!,
      scope = { tenantId: workspace, userId: p.userId };
    const call = (op = '', body?: unknown, id = workspace) =>
      handler(
        request('/v1/tenants/' + id + '/webhooks' + (op ? '/' + op : ''), {
          method: op ? 'POST' : 'GET',
          headers: {
            cookie: 'session=' + session.token + '; csrf=hook',
            'x-csrf-token': 'hook',
            'content-type': 'application/json'
          },
          body: JSON.stringify(body)
        })
      );

    const flow = (op: string, body: unknown) => workflows(db, scope, op, body);
    const signal = { kind: 'signal' },
      finish = { kind: 'finish' };
    const config = {
      expected: 0,
      name: 'Signed notification',
      trigger: 'manual',
      steps: [{ kind: 'approval' }, signal, finish]
    };
    for (const steps of [
      [signal, signal, finish],
      [{ ...signal, url: 'https://example.com/arbitrary' }, finish]
    ])
      expect((await flow('save', { ...config, steps })).status).toBe(400);
    const { id } = await (await flow('save', config)).json();
    expect((await flow('manage', { id, action: 'active' })).status).toBe(200);
    const tick = () =>
      tickTenant(db, workspace, {
        answer: async () => {
          throw Error('Unexpected provider call');
        }
      });
    const sql = (q: string) => db.withTenantScope(scope, (c) => c.query(q));
    const events = () => sql('SELECT payload,state FROM webhook_deliveries');
    const otherSession = (await auth.register(
      crypto.randomUUID() + '@example.invalid',
      crypto.randomUUID(),
      'Separate'
    ))!;
    const other = (await auth.principal(otherSession.token))!;
    const foreign = { tenantId: [...other.memberships.keys()][0]!, userId: other.userId };
    for (const subscribed of [false, true]) {
      if (subscribed)
        expect(
          (await call('subscribe', { event: 'run.signal', endpoint: 'https://example.com/run' }))
            .status
        ).toBe(200);
      const run = { id, question: 'private details', requestId: crypto.randomUUID() };
      const { id: runId } = await (await flow('run', run)).json();
      expect(runId).toBeTruthy();
      expect((await (await flow('run', run)).json()).id).toBe(runId);
      await tick();
      const approval = { action: 'approve', id: runId };
      expect((await workflows(db, foreign, 'manage', approval)).status).toBe(409);
      expect((await events()).rows).toHaveLength(0);
      expect((await flow('manage', approval)).status).toBe(200);
      await Promise.all([tick(), tick()]);
      await tick();
      const result = await db.withTenantScope(scope, (c) =>
        c.query(
          "SELECT r.state,r.error,s.detail FROM agent_runs r JOIN agent_run_steps s ON s.run_id=r.id AND s.tenant_id=r.tenant_id WHERE r.id=$1 AND s.kind='signal'",
          [runId]
        )
      );
      expect(result.rows).toEqual([
        subscribed
          ? { state: 'done', error: null, detail: { queued: 1, next: 2 } }
          : { state: 'failed', error: 'NO_SIGNAL_SUBSCRIBER', detail: { queued: 0 } }
      ]);
      if (!subscribed) continue;
      expect((await events()).rows).toEqual([
        {
          state: 'pending',
          payload: {
            action: 'run.signal',
            tenantId: workspace,
            targetId: runId,
            eventId: expect.any(String),
            occurredAt: expect.any(String)
          }
        }
      ]);
      expect(
        (
          await db.withTenantScope(foreign, (c) =>
            c.query('SELECT payload FROM webhook_deliveries')
          )
        ).rows
      ).toHaveLength(0);
      await deliverOne(db, workspace, async () => 204);
      expect((await events()).rows[0]?.state).toBe('delivered');
    }
  });
  it('schedules one private follow-up event and suppresses obsolete dispatch and retry', async () => {
    const auth = new AuthenticationService(db);
    const session = (await auth.register(
      crypto.randomUUID() + '@example.invalid',
      crypto.randomUUID(),
      'Hook owner'
    ))!;
    const p = (await auth.principal(session.token))!,
      workspace = [...p.memberships.keys()][0]!,
      scope = { tenantId: workspace, userId: p.userId };
    const call = (op = '', body?: unknown, id = workspace) =>
      handler(
        request('/v1/tenants/' + id + '/webhooks' + (op ? '/' + op : ''), {
          method: op ? 'POST' : 'GET',
          headers: {
            cookie: 'session=' + session.token + '; csrf=hook',
            'x-csrf-token': 'hook',
            'content-type': 'application/json'
          },
          body: JSON.stringify(body)
        })
      );

    const sub = await call('subscribe', {
      endpoint: 'https://example.com/due',
      event: 'lead.follow_up_due'
    });
    expect(sub.status).toBe(200);
    const sql = (q: string) => db.withTenantScope(scope, (c) => c.query(q));
    await sql(
      "INSERT INTO leads(tenant_id,name,notes,consented_at,status,follow_up) SELECT app_tenant_id(),'Private','sensitive',now(),stage::lead_status,day FROM (VALUES('qualified',current_date-1),('closed',current_date-1),('new',current_date+2),('contacted',NULL)) AS f(stage,day)"
    );
    const tick = () =>
      tickTenant(db, workspace, {
        answer: async () => {
          throw Error('No provider expected');
        }
      });
    await Promise.all([tick(), tick()]);
    const events = () =>
      sql(
        'SELECT payload,state FROM webhook_deliveries WHERE tenant_id=app_tenant_id() ORDER BY created_at'
      );
    const initial = await events();
    expect(initial.rows).toHaveLength(1);
    expect(initial.rows[0]!.payload).toEqual({
      eventId: expect.any(String),
      tenantId: workspace,
      targetId: expect.any(String),
      occurredAt: expect.any(String),
      action: 'lead.follow_up_due'
    });
    await sql("UPDATE leads SET notes='changed' WHERE status='qualified'");
    await tick();
    expect((await events()).rows).toHaveLength(1);
    await db.withTenantScope({ tenantId: other, userId: owner }, async (c) =>
      expect(
        (await c.query('SELECT 1 FROM webhook_deliveries WHERE tenant_id=$1', [workspace])).rows
      ).toHaveLength(0)
    );
    const send = vi.fn(async () => 503);
    await deliverOne(db, workspace, send);
    expect(send).toHaveBeenCalledTimes(1);
    await sql("UPDATE leads SET follow_up=NULL WHERE status='qualified'");
    await sql('UPDATE webhook_deliveries SET next_at=now()');
    await deliverOne(db, workspace, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await events()).rows[0]!.state).toBe('cancelled');
    await sql("UPDATE leads SET follow_up=current_date-1 WHERE status='qualified'");
    await tick();
    expect((await events()).rows).toHaveLength(2);
    await sql("UPDATE leads SET status='closed' WHERE status='qualified'");
    await deliverOne(db, workspace, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await events()).rows[1]!.state).toBe('cancelled');
  });
  it('fences webhook leases, checks consented owner scope, rotates keys and consumes signed deliveries once', async () => {
    const auth = new AuthenticationService(db);
    const session = (await auth.register(
      crypto.randomUUID() + '@example.invalid',
      crypto.randomUUID(),
      'Hook owner'
    ))!;
    const p = (await auth.principal(session.token))!,
      workspace = [...p.memberships.keys()][0]!,
      scope = { tenantId: workspace, userId: p.userId };
    const call = (op = '', body?: unknown, id = workspace) =>
      handler(
        request('/v1/tenants/' + id + '/webhooks' + (op ? '/' + op : ''), {
          method: op ? 'POST' : 'GET',
          headers: {
            cookie: 'session=' + session.token + '; csrf=hook',
            'x-csrf-token': 'hook',
            'content-type': 'application/json'
          },
          body: JSON.stringify(body)
        })
      );
    expect((await call('', undefined, other)).status).toBe(403);
    const sub = { endpoint: 'https://example.com/events', event: 'support.opened' };
    expect((await call('subscribe', { ...sub, endpoint: 'https://127.0.0.1' })).status).toBe(400);
    const r = await call('subscribe', sub);
    expect(r.status).toBe(200);
    const { id, signingKey } = await r.json();
    expect(typeof signingKey).toBe('string');
    expect((await call('subscribe', sub)).status).toBe(409);
    const sql = (q: string) => db.withTenantScope(scope, (c) => c.query(q));
    await sql(
      "INSERT INTO audit_logs(tenant_id,action,target_type,target_id) VALUES(app_tenant_id(),'support.opened','ticket',gen_random_uuid())"
    );
    const list = async () => (await call()).json();
    const info = await list();
    expect(info.subscriptions[0]).not.toHaveProperty('encrypted_key');
    expect(info.subscriptions[0]).not.toHaveProperty('signingKey');
    const delivery = info.deliveries[0].id;
    expect(
      (
        await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
          c.query('SELECT id FROM webhook_deliveries WHERE id=$1', [delivery])
        )
      ).rows
    ).toHaveLength(0);
    await call('disable', { id });
    await sql(
      "UPDATE webhook_deliveries SET next_at=now()-interval '10 minutes' WHERE tenant_id=app_tenant_id()"
    );
    const metrics = () => webhookMetrics(db, scope, 300000);
    expect(await metrics()).toEqual({
      dead: 0,
      overdue: 0,
      paused: 1,
      alert: false,
      thresholdMs: 300000
    });
    expect(await webhookMetrics(db, { tenantId: tenant, userId: owner }, 300000)).toMatchObject({
      dead: 0,
      overdue: 0,
      paused: 0,
      alert: false
    });
    const fail = vi.fn(async () => 503);
    await deliverOne(db, workspace, fail);
    expect(fail).not.toHaveBeenCalled();
    await call('enable', { id });
    expect(await metrics()).toMatchObject({ paused: 0, overdue: 1, alert: true });
    await Promise.all([deliverOne(db, workspace, fail), deliverOne(db, workspace, fail)]);
    expect(fail).toHaveBeenCalledTimes(1);
    expect((await list()).deliveries[0]).toMatchObject({ state: 'pending', last_status: 503 });
    await sql(
      "UPDATE webhook_deliveries SET state='sending',lease=gen_random_uuid(),attempts=4,next_at=now()-interval '1 minute' WHERE tenant_id=app_tenant_id()"
    );
    await deliverOne(db, workspace, fail);
    expect((await list()).deliveries[0].state).toBe('dead');
    expect(await metrics()).toMatchObject({ dead: 1, overdue: 0, alert: true });
    const next = (await (await call('rotate', { id })).json()).signingKey;
    expect((await call('replay', { id: delivery })).status).toBe(200);
    let raw = '',
      h = new Headers();
    await deliverOne(db, workspace, async (_, body, headers) => {
      raw = body;
      h = new Headers(headers);
      return 204;
    });
    expect((await list()).deliveries[0].state).toBe('delivered');
    expect(await metrics()).toMatchObject({ dead: 0, overdue: 0, alert: false });
    expect(
      verifyDelivery(
        { subscription: id, tenantId: workspace, key: next, version: 2, action: 'support.opened' },
        h,
        raw
      ).deliveryId
    ).toBe(delivery);
    const apply = vi.fn(async () => {});
    const consume = (key = next, text = raw, now = Date.now(), tenantScope = scope, fn = apply) =>
      db.withTenantScope(tenantScope, (c) => consumeEvent(c, id, key, 2, h, text, fn, now));
    await expect(consume(signingKey)).rejects.toThrow('INVALID_EVENT_SIGNATURE');
    await expect(consume(next, raw + ' ')).rejects.toThrow('INVALID_EVENT_SIGNATURE');
    await expect(consume(next, raw, Date.now() + 310000)).rejects.toThrow(
      'INVALID_EVENT_SIGNATURE'
    );
    await expect(
      consume(next, raw, Date.now(), { tenantId: tenant, userId: owner })
    ).rejects.toThrow('EVENT_CONFLICT');
    apply.mockRejectedValueOnce(new Error('rollback'));
    await expect(consume()).rejects.toThrow('rollback');
    expect((await Promise.all([consume(), consume()])).sort()).toEqual(['applied', 'duplicate']);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(h.get('x-rag-schema')).toBe('1');
    h.set('x-rag-schema', '2');
    await expect(consume()).rejects.toThrow('INVALID_EVENT_SIGNATURE');
    h.delete('x-rag-schema');
    expect(await consume()).toBe('duplicate');
    const documented = readFileSync('docs/webhook-events.md', 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.startsWith('- `'))
      .map((line) => line.slice(3, -1));
    expect(info.events).toEqual(documented);
    expect(new Set(documented).size).toBe(53);
    // Check all database constraints and the transactional trigger without persisting subscriptions.
    await expect(
      db.withTenantScope(scope, async (c) => {
        for (const event of documented) {
          await c.query(
            "INSERT INTO webhook_subscriptions(tenant_id,owner_id,endpoint,event_type,encrypted_key) SELECT tenant_id,owner_id,'https://example.invalid/contract', $1,encrypted_key FROM webhook_subscriptions WHERE tenant_id=app_tenant_id() AND id=$2",
            [event, id]
          );
        }
        await c.query(
          "INSERT INTO audit_logs(tenant_id,action,target_type,target_id,metadata) SELECT app_tenant_id(),action,'fixture',gen_random_uuid(),jsonb_build_object('private','excluded') FROM unnest($1::text[]) AS t(action)",
          [documented]
        );
        const rows = await c.query(
          "SELECT payload FROM webhook_deliveries d JOIN webhook_subscriptions s ON (s.tenant_id,s.id)=(d.tenant_id,d.subscription_id) WHERE d.tenant_id=app_tenant_id() AND s.endpoint='https://example.invalid/contract'"
        );
        expect(rows.rows.map((x) => x.payload.action).sort()).toEqual([...documented].sort());
        for (const { payload } of rows.rows)
          expect(Object.keys(payload).sort()).toEqual([
            'action',
            'eventId',
            'occurredAt',
            'targetId',
            'tenantId'
          ]);
        throw Error('rollback catalogue fixtures');
      })
    ).rejects.toThrow('rollback catalogue fixtures');
    expect((await list()).subscriptions).toHaveLength(1);
    expect(info.events).toEqual(
      expect.arrayContaining([
        'support.escalated',
        'invoice.created',
        'payment.recorded',
        'subscription.assigned',
        'workflow.approve'
      ])
    );
    expect((await call('subscribe', { ...sub, event: 'unknown.action' })).status).toBe(400);
    for (const event of ['support.escalated', 'payment.recorded', 'workflow.approve']) {
      expect((await call('subscribe', { ...sub, event })).status).toBe(200);
      const emit = async (rollback: boolean) =>
        db.withTenantScope(scope, async (c) => {
          await c.query(
            "INSERT INTO audit_logs(tenant_id,action,target_type,target_id,metadata) VALUES(app_tenant_id(),$1,'test',gen_random_uuid(),jsonb_build_object('private','hidden'))",
            [event]
          );
          if (rollback) throw Error('aborted');
        });
      await expect(emit(true)).rejects.toThrow('aborted');
      await emit(false);
      const payloads = await sql(
        "SELECT payload FROM webhook_deliveries WHERE tenant_id=app_tenant_id() AND state='pending'"
      );
      expect(payloads.rows).toHaveLength(1);
      expect(payloads.rows[0]!.payload.action).toBe(event);
      expect(Object.keys(payloads.rows[0]!.payload).sort()).toEqual([
        'action',
        'eventId',
        'occurredAt',
        'targetId',
        'tenantId'
      ]);
      await deliverOne(db, workspace, async () => 204);
    }
  });
  it('binds assistant approval to a revision and meters only authorized calls for that run', async () => {
    const auth = new AuthenticationService(db);
    const session = await auth.register(
      crypto.randomUUID() + '@example.invalid',
      crypto.randomUUID(),
      'Review owner'
    );
    const principal = (await auth.principal(session!.token))!;
    const tenantId = [...principal.memberships.keys()][0]!;
    const scope = { tenantId, userId: principal.userId },
      bot = crypto.randomUUID();
    const headers = {
      cookie: 'session=' + session!.token + '; csrf=review',
      'x-csrf-token': 'review',
      'x-forwarded-for': tenantId
    };
    const path = '/v1/tenants/' + tenantId + '/chatbots';
    const patch = (body: unknown, id = bot) =>
      handler(request(path + '/' + id, { method: 'PATCH', headers, body: JSON.stringify(body) }));
    for (const value of [
      { name: ['bad'] },
      { name: 'x'.repeat(121) },
      { name: 'bad', responseStyle: 'override' },
      { name: 'bad', language: 'en?' }
    ]) {
      expect(
        (await handler(request(path, { method: 'POST', headers, body: JSON.stringify(value) })))
          .status
      ).toBe(400);
    }
    vi.stubEnv('CREDENTIAL_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
    vi.stubEnv(
      'PROVIDER_PRICING_USD_MICROS_PER_MILLION',
      JSON.stringify([
        { kind: 'chat', provider: 'openai', model: 'chat', input: 1000000, output: 3000000 },
        { kind: 'embedding', provider: 'openai', model: 'embed', input: 1000000, output: 0 }
      ])
    );
    try {
      await db.withTenantScope(scope, async (c) => {
        await c.query(
          "INSERT INTO chatbots(id,tenant_id,name,is_active) VALUES($1,app_tenant_id(),'Review specialist',true)",
          [bot]
        );
        await c.query(
          "INSERT INTO provider_credentials(tenant_id,kind,provider,model,encrypted_secret,encryption_key_id) VALUES (app_tenant_id(),'embedding','openai','embed',$1,'test'),(app_tenant_id(),'chat','openai','chat',$1,'test')",
          [encryptCredential(crypto.randomUUID())]
        );
        await c.query(
          `WITH src AS (INSERT INTO knowledge_sources(tenant_id,chatbot_id,name) VALUES(app_tenant_id(),$1,'test') RETURNING id),
          doc AS (INSERT INTO documents(tenant_id,knowledge_source_id,filename,storage_key,mime_type,byte_size,status) SELECT app_tenant_id(),id,'test.txt',id::text,'text/plain',4,'indexed' FROM src RETURNING id),
          chunk AS (INSERT INTO document_chunks(tenant_id,document_id,chunk_index,content) SELECT app_tenant_id(),id,0,'test' FROM doc RETURNING id)
          INSERT INTO embeddings(tenant_id,chunk_id,provider,model,dimensions,embedding) SELECT app_tenant_id(),id,'openai','embed',2,'[1,0]'::vector FROM chunk`,
          [bot]
        );
      });
      const http = vi.fn<typeof fetch>(async (url) =>
        String(url).endsWith('/embeddings')
          ? Response.json({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 3 } })
          : Response.json({
              choices: [{ message: { content: 'Fixture answer' } }],
              usage: { prompt_tokens: 2, completion_tokens: 2 }
            })
      );
      const rag = new RagService(db, new ProviderRegistry(http));
      const tick = () => tickTenant(db, tenantId, rag);
      const call = (op: string, body?: unknown) => workflows(db, scope, op, body);
      const list = async () => (await call('list')).json();
      const latest = async () => (await list()).runs[0];
      const grant = () => call('access', { id: bot, allow: true, requireApproval: true });
      expect((await grant()).status).toBe(200);
      const flow = await (
        await call('save', {
          name: 'Review',
          trigger: 'manual',
          expected: 0,
          steps: [{ kind: 'agent', bot, context: 'question' }, { kind: 'finish' }]
        })
      ).json();
      const manage = (action: string) => call('manage', { id: flow.id, action });
      expect((await manage('active')).status).toBe(200);
      const queue = async () =>
        (
          await call('run', {
            id: flow.id,
            requestId: crypto.randomUUID(),
            question: 'Review test'
          })
        ).json();
      const { id } = await queue();
      await tick();
      const pending = await latest();
      expect(pending).toMatchObject({
        id,
        state: 'approval',
        step: 0,
        pending_input: 'Review test',
        provider_requests: 0,
        approval_revision: '1'
      });
      const approve = (approvalRevision?: string, expectedStep = 0) =>
        call('manage', { id, action: 'approve', expectedStep, approvalRevision });
      expect((await approve()).status).toBe(409);
      expect((await approve('1', 1)).status).toBe(409);
      expect((await approve('1')).status).toBe(200);
      expect((await patch({ instructions: 'Revised instructions' })).status).toBe(200);
      await tick();
      expect(await latest()).toMatchObject({ state: 'approval', approval_revision: '2' });
      expect((await approve('1')).status).toBe(409);
      expect(http).not.toHaveBeenCalled();
      const responses = await Promise.all([approve('2'), approve('2')]);
      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      await tick();
      await tick();
      expect(await latest()).toMatchObject({
        id,
        state: 'done',
        provider_requests: 2,
        recorded_tokens: '7',
        estimated_cost_micros: '11',
        latency_samples: 2,
        result: { answer: 'Fixture answer' }
      });
      expect(http).toHaveBeenCalledTimes(2);
      await expect(
        db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
          c.query(
            "INSERT INTO usage_records(tenant_id,chatbot_id,agent_run_id,kind,outcome,provider,model) VALUES(app_tenant_id(),$1,$2,'chat','failed','fixture','chat')",
            [publicBot, id]
          )
        )
      ).rejects.toMatchObject({ code: '23503' });
      const remove = (id: string) =>
        handler(request(path + '/' + id, { method: 'DELETE', headers }));
      expect((await remove(publicBot)).status).toBe(404);
      expect((await remove(bot)).status).toBe(409);
      expect(
        (
          await db.withTenantScope(scope, (c) =>
            c.query('SELECT chatbot_id FROM knowledge_sources WHERE tenant_id=app_tenant_id()')
          )
        ).rows
      ).toEqual([{ chatbot_id: bot }]);
      const spare = crypto.randomUUID();
      await db.withTenantScope(scope, (c) =>
        c.query("INSERT INTO chatbots(tenant_id,id,name) VALUES(app_tenant_id(),$1,'Spare')", [
          spare
        ])
      );
      expect((await remove(spare)).status).toBe(204);
      expect((await remove(spare)).status).toBe(404);
      const next = await queue();
      expect((await patch({ archived: true }, publicBot)).status).toBe(409);
      expect((await patch({ archived: true, isActive: true })).status).toBe(400);
      expect((await patch({ archived: true })).status).toBe(200);
      expect((await patch({ archived: true })).status).toBe(409);
      expect((await patch({ isActive: true })).status).toBe(404);
      expect((await grant()).status).toBe(404);
      expect((await list()).bots).toEqual([]);
      await tick();
      expect(await latest()).toMatchObject({
        id: next.id,
        state: 'failed',
        error: 'AGENT_ACCESS_REVOKED',
        provider_requests: 0
      });
      expect(http).toHaveBeenCalledTimes(2);
      expect((await patch({ archived: false })).status).toBe(200);
      expect((await list()).bots[0]).toMatchObject({
        id: bot,
        is_active: false,
        allow_workflow_rag: false
      });
      expect((await grant()).status).toBe(404);
      expect((await patch({ isActive: true })).status).toBe(200);
      expect((await grant()).status).toBe(200);
      expect((await manage('archived')).status).toBe(200);
      expect((await manage('restore')).status).toBe(200);
      expect((await list()).flows[0].state).toBe('paused');

      // Exercise the evaluation path with the same encrypted HTTP fixture and real vector index.
      expect((await call('access', { id: bot, allow: true, requireApproval: false })).status).toBe(
        200
      );
      const check = {
        kind: 'answered',
        question: 'Review test',
        contains: 'fixture',
        filename: 'test.txt'
      };
      const step = { kind: 'agent', bot, context: 'question', check };
      const scenario = {
        name: 'Retrieval case',
        expected: 0,
        trigger: 'manual',
        steps: [step, { kind: 'finish' }]
      };
      for (const change of [
        { trigger: 'interval', minutes: 60 },
        { trigger: 'support.opened' },
        { steps: [step, { kind: 'approval' }, { kind: 'finish' }] },
        { steps: [{ ...step, bot: publicBot }, { kind: 'finish' }] }
      ]) {
        expect((await call('save', { ...scenario, ...change })).status).toBe(400);
      }
      const saved = await (await call('save', scenario)).json();
      const enable = () => call('manage', { id: saved.id, action: 'active' });
      expect((await enable()).status).toBe(200);
      const run = {
        id: saved.id,
        requestId: crypto.randomUUID(),
        question: check.question,
        expectedRevision: 1
      };
      for (const change of [
        { question: 'Different' },
        { expectedRevision: 2 },
        { expectedRevision: undefined }
      ]) {
        expect((await call('run', { ...run, ...change })).status).toBe(409);
      }
      expect((await workflows(db, { userId: owner, tenantId: tenant }, 'run', run)).status).toBe(
        409
      );
      expect((await call('run', run)).status).toBe(201);
      expect((await call('run', run)).status).toBe(200);
      await tick();
      await tick();
      expect(await latest()).toMatchObject({
        state: 'done',
        provider_requests: 2,
        recorded_tokens: '7',
        revision: 1,
        history: [
          {
            detail: {
              evaluation: { passed: true, expected: check, answerMatched: true, sourceRank: 1 }
            }
          },
          { kind: 'finish' }
        ]
      });
      const updated = await call('save', {
        ...scenario,
        id: saved.id,
        expected: 1,
        steps: [
          { ...step, check: { kind: 'no_context', question: check.question } },
          { kind: 'finish' }
        ]
      });
      expect(updated.status).toBe(201);
      expect((await enable()).status).toBe(200);
      expect((await call('run', { ...run, requestId: crypto.randomUUID() })).status).toBe(409);
      expect(
        (await call('run', { ...run, requestId: crypto.randomUUID(), expectedRevision: 2 })).status
      ).toBe(201);
      await tick();
      expect(await latest()).toMatchObject({
        state: 'failed',
        error: 'EVALUATION_MISMATCH',
        revision: 2,
        provider_requests: 2,
        history: [{ detail: { status: 'answered', evaluation: { passed: false } } }]
      });
      expect((await list()).runs[1].history[0].detail.evaluation.passed).toBe(true);
      expect(http).toHaveBeenCalledTimes(6);
      const second = await (await call('save', { ...scenario, name: 'Positive control' })).json();
      const a = { id: saved.id, revision: 2 },
        b = { id: second.id, revision: 1 };
      const requestId = crypto.randomUUID();
      const postBatch = (target: string, cases = [a, b], h: Record<string, string> = headers) =>
        handler(
          request('/v1/tenants/' + target + '/workflows/batch', {
            method: 'POST',
            headers: h,
            body: JSON.stringify({ requestId, cases })
          })
        );
      const batch = (cases = [a, b]) => postBatch(tenantId, cases);
      expect((await postBatch(crypto.randomUUID())).status).toBe(403);
      expect((await postBatch(tenantId, [a, b], { cookie: headers.cookie })).status).toBe(403);
      expect((await postBatch(tenantId, [a, b], {})).status).toBe(401);
      expect((await batch()).status).toBe(409);
      expect((await call('manage', { id: b.id, action: 'active' })).status).toBe(200);
      expect((await batch([a, a])).status).toBe(400);
      expect((await batch([{ ...a, revision: 1 }, b])).status).toBe(409);
      expect((await batch([a, { ...b, id: crypto.randomUUID() }])).status).toBe(409);
      const batchReplies = await Promise.all([batch(), batch([b, a])]);
      expect(batchReplies.map((r) => r.status).sort()).toEqual([200, 201]);
      const submitted = await batchReplies[0]!.json();
      expect(await batchReplies[1]!.json()).toEqual(submitted);
      expect(submitted.runs).toHaveLength(2);
      expect((await batch([a, { ...b, revision: 2 }])).status).toBe(409);
      await tick();
      await tick();
      await tick();
      const results = (await list()).runs.slice(0, 2);
      expect(results.map((r: { state: string }) => r.state).sort()).toEqual(['done', 'failed']);
      expect(results.map((r: { id: string }) => r.id).sort()).toEqual(
        submitted.runs.map((r: { id: string }) => r.id).sort()
      );
      expect(http).toHaveBeenCalledTimes(10);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30000);
  it('executes a versioned specialist chain with explicit permission, approval, branch and recovery', async () => {
    const auth = new AuthenticationService(db);
    const session = await auth.register(
      crypto.randomUUID() + '@example.invalid',
      crypto.randomUUID(),
      'Automation owner'
    );
    const p = (await auth.principal(session!.token))!,
      workspace = [...p.memberships.keys()][0]!,
      scope = { tenantId: workspace, userId: p.userId };
    const bots = [crypto.randomUUID(), crypto.randomUUID()];
    for (const bot of bots)
      await db.withTenantScope(scope, (c) =>
        c.query(
          "INSERT INTO chatbots(id,tenant_id,name,is_active) VALUES($1,app_tenant_id(),'Specialist',true)",
          [bot]
        )
      );
    const call = (op: string, body: unknown) => workflows(db, scope, op, body);
    const definition = {
      name: 'Route support',
      expected: 0,
      trigger: 'support.opened',
      steps: [
        { kind: 'branch', contains: 'review', otherwise: 4 },
        { kind: 'agent', bot: bots[0], context: 'question' },
        { kind: 'approval' },
        { kind: 'agent', bot: bots[1], context: 'previous' },
        { kind: 'finish' }
      ]
    };
    expect((await call('save', definition)).status).toBe(400);
    for (const id of bots) expect((await call('access', { id, allow: true })).status).toBe(200);
    expect(
      (
        await call('save', {
          ...definition,
          steps: [{ kind: 'branch', contains: 'x', otherwise: 0 }, { kind: 'finish' }]
        })
      ).status
    ).toBe(400);
    const flow = await (await call('save', definition)).json();
    expect(flow.revision).toBe(1);
    expect((await call('manage', { id: flow.id, action: 'active' })).status).toBe(200);
    const key = crypto.randomUUID(),
      payload = { id: flow.id, requestId: key, question: 'please review' };
    const runs = await Promise.all([call('run', payload), call('run', payload)]);
    const ids = await Promise.all(runs.map((r) => r.json()));
    expect(ids[0].id).toBe(ids[1].id);
    const runId = ids[0].id;
    await db.withTenantScope(scope, (c) =>
      c.query(
        `INSERT INTO usage_records(tenant_id,chatbot_id,agent_run_id,kind,outcome,provider,model,input_tokens,output_tokens,estimated_cost_micros,duration_ms)
         VALUES(app_tenant_id(),$1,$2,'embedding','succeeded','fixture','embed',4,0,100,40),
               (app_tenant_id(),$1,$2,'chat','succeeded','fixture','chat',6,3,300,160),
               (app_tenant_id(),$1,$2,'chat','failed','fixture','chat',0,0,0,80)`,
        [bots[0], runId]
      )
    );
    const rag = {
      answer: vi.fn(async (q: { question: string; agentRunId?: string }) => ({
        status: 'answered' as const,
        answer: q.question.includes('review') ? 'Fixture answer' : 'Other fixture answer',
        sources: [],
        memorySources: []
      }))
    };
    const tick = () => tickTenant(db, workspace, rag);
    const state = async (id: string) =>
      (
        await db.withTenantScope(scope, (c) =>
          c.query('SELECT state,error FROM agent_runs WHERE id=$1', [id])
        )
      ).rows[0];
    await tick();
    await tick();
    await tick();
    expect((await state(runId))?.state).toBe('approval');
    expect(rag.answer.mock.calls).toHaveLength(1);
    expect(rag.answer.mock.calls[0]?.[0].agentRunId).toBe(runId);
    const runMetrics = (
      await call('list', undefined).then((response) => response.json())
    ).runs.find((run: { id: string }) => run.id === runId);
    expect(runMetrics).toMatchObject({
      provider_requests: 3,
      recorded_tokens: '13',
      estimated_cost_micros: '400',
      latency_samples: 3,
      provider_failures: 1
    });
    expect(runMetrics.average_latency_ms).toBeCloseTo(280 / 3, 3);
    expect(
      (
        await workflows(db, { tenantId: other, userId: owner }, 'manage', {
          id: runId,
          action: 'approve'
        })
      ).status
    ).toBe(409);
    await call('manage', { id: runId, action: 'approve' });
    await tick();
    await tick();
    expect((await state(runId))?.state).toBe('done');
    expect(rag.answer.mock.calls[1]?.[0].question).toContain(
      'Prior specialist response:\nFixture answer'
    );
    await db.withTenantScope(scope, (c) =>
      c.query(
        "INSERT INTO support_tickets(tenant_id,opened_by,request_id,subject,description,category) VALUES(app_tenant_id(),app_user_id(),gen_random_uuid(),'unrelated','topic','technical')"
      )
    );
    await tick();
    await tick();
    expect(rag.answer.mock.calls).toHaveLength(2);
    const outcomes = async (id: string) =>
      (
        await db.withTenantScope(scope, (c) =>
          c.query(
            "SELECT action FROM audit_logs WHERE tenant_id=app_tenant_id() AND target_type='agent_run' AND target_id=$1 AND action LIKE 'run.%' ORDER BY action",
            [id]
          )
        )
      ).rows.map((r) => r.action);
    expect(await outcomes(runId)).toEqual(['run.awaiting_approval', 'run.completed']);
    const stalled = await (
      await call('run', { ...payload, requestId: crypto.randomUUID() })
    ).json();
    await db.withTenantScope(scope, (c) =>
      c.query(
        "UPDATE agent_runs SET state='calling',next_at=now()-interval '1 minute' WHERE id=$1",
        [stalled.id]
      )
    );
    await tick();
    expect(await state(stalled.id)).toMatchObject({
      state: 'failed',
      error: 'CALL_OUTCOME_UNKNOWN'
    });
    const last = await (await call('run', { ...payload, requestId: crypto.randomUUID() })).json();
    await call('manage', { id: last.id, action: 'cancel' });
    await tick();
    expect((await state(last.id))?.state).toBe('cancelled');
    expect(await outcomes(stalled.id)).toEqual(['run.failed']);
    expect(await outcomes(last.id)).toEqual([]);
  }, 30000);
  it('isolates demo previews and atomically converts a verified prospect exactly once', async () => {
    const auth = new AuthenticationService(db);
    const email = crypto.randomUUID() + '@example.invalid';
    const signup = await auth.register(email, crypto.randomUUID(), 'Demo recipient');
    const recipient = (await auth.principal(signup!.token))!;
    const recipientTenant = [...recipient.memberships.keys()][0]!;
    const creator = { tenantId: tenant, userId: owner },
      target = { tenantId: recipientTenant, userId: recipient.userId };
    const lead = (
      await db.withTenantScope(creator, (c) =>
        c.query(
          'INSERT INTO leads(tenant_id,email,consented_at) VALUES(app_tenant_id(),$1,now()) RETURNING id',
          [email]
        )
      )
    ).rows[0]!.id;
    const create = { leadId: lead, website: 'https://example.com', consent: true, days: 2 };
    const allowance = async () => {};
    const read = async () => ({ title: 'Example studio', url: 'https://example.com/' });
    expect((await handleDemos(db, target, 'create', create, allowance, read)).status).toBe(404);
    const issue = async () => {
      const result = await handleDemos(db, creator, 'create', create, allowance, read);
      expect(result.status).toBe(201);
      return result.json();
    };
    const demo = await issue(),
      redeem = (action: string, code = demo.code, limit = allowance) =>
        handleDemos(db, target, 'offer', { action, code }, limit);
    expect((await redeem('preview')).status).toBe(404);
    await db.withTenantScope(target, (c) =>
      c.query(
        'INSERT INTO workspace_email_verification(tenant_id,user_id,email,challenge_id,expires_at,verified_at) VALUES(app_tenant_id(),app_user_id(),$1,gen_random_uuid(),now(),now())',
        [email]
      )
    );
    expect((await (await redeem('preview')).json()).title).toBe('Example studio');
    await expect(
      redeem('convert', demo.code, async () => {
        throw new Error('quota');
      })
    ).rejects.toThrow('quota');
    expect((await (await redeem('preview')).json()).converted).toBe(false);
    expect((await (await redeem('preview')).json()).chatbotId).toBeNull();
    const both = await Promise.all([redeem('convert'), redeem('convert')]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    for (const r of both)
      expect(await r.json()).toMatchObject({ converted: true, chatbotId: demo.id });
    expect((await (await redeem('preview')).json()).chatbotId).toBe(demo.id);
    const bots = await db.withTenantScope(target, (c) =>
      c.query('SELECT is_active,welcome_message FROM chatbots WHERE id=$1', [demo.id])
    );
    expect(bots.rows).toEqual([{ is_active: false, welcome_message: 'Ask about Example studio.' }]);
    expect(
      (await handleDemos(db, target, 'manage', { id: demo.id, action: 'revoke' }, allowance)).status
    ).toBe(404);
    const expired = await issue();
    await db.withTenantScope(creator, (c) =>
      c.query("UPDATE prospect_demos SET expires_at=now()-interval '1 minute' WHERE id=$1", [
        expired.id
      ])
    );
    expect((await redeem('convert', expired.code)).status).toBe(404);
    expect(
      (await handleDemos(db, creator, 'manage', { id: expired.id, action: 'purge' }, allowance))
        .status
    ).toBe(200);
  });
  it('links cases to workspace conversations, deduplicates retries and preserves cases after transcript removal', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const headers = { cookie: 'session=' + session!.token + '; csrf=case', 'x-csrf-token': 'case' };
    const source = crypto.randomUUID(),
      foreign = crypto.randomUUID(),
      remoteBot = crypto.randomUUID(),
      key = crypto.randomUUID();
    const send = (conversationId: string | null) =>
      handler(
        request('/v1/tenants/' + tenant + '/support-tickets', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            subject: 'Transcript review',
            description: 'Check this response.',
            category: 'technical',
            requestId: key,
            conversationId
          })
        })
      );
    await db.withTenantScope({ tenantId: other, userId: owner }, async (c) => {
      await c.query(
        "INSERT INTO chatbots(id,tenant_id,name) VALUES($1,app_tenant_id(),'Foreign source')",
        [remoteBot]
      );
      await c.query(
        'INSERT INTO conversations(id,tenant_id,chatbot_id) VALUES($1,app_tenant_id(),$2)',
        [foreign, remoteBot]
      );
    });
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query('INSERT INTO conversations(id,tenant_id,chatbot_id) VALUES($1,app_tenant_id(),$2)', [
        source,
        publicBot
      ])
    );
    try {
      expect((await send(foreign)).status).toBe(404);
      const first = await send(source);
      expect(first.status).toBe(201);
      const item = await first.json();
      expect(item.conversation_id).toBe(source);
      expect((await (await send(source)).json()).id).toBe(item.id);
      expect((await send(null)).status).toBe(409);
      await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
        c.query('DELETE FROM conversations WHERE id=$1', [source])
      );
      const result = await handler(
        request('/v1/tenants/' + tenant + '/support-tickets/' + item.id, { headers })
      );
      expect(result.status).toBe(200);
      expect((await result.json()).ticket.conversation_id).toBeNull();
    } finally {
      await db.withTenantScope({ tenantId: other, userId: owner }, async (c) => {
        await c.query('DELETE FROM conversations WHERE id=$1', [foreign]);
        await c.query('DELETE FROM chatbots WHERE id=$1', [remoteBot]);
      });
    }
  });
  it('keeps knowledge assignments tenant-local, preserves assignment on rename and returns deletion status', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const headers = {
      cookie: 'session=' + session!.token + '; csrf=sources',
      'x-csrf-token': 'sources'
    };
    const remote = crypto.randomUUID();
    await db.withTenantScope({ tenantId: other, userId: owner }, (c) =>
      c.query(
        "INSERT INTO chatbots(id,tenant_id,name) VALUES($1,app_tenant_id(),'Other assistant')",
        [remote]
      )
    );
    const source = (method: string, path: string, data?: object) =>
      handler(
        request('/v1/tenants/' + tenant + '/knowledge-sources' + path, {
          method,
          headers,
          ...(data ? { body: JSON.stringify(data) } : {})
        })
      );
    try {
      expect((await source('POST', '', { name: 'Foreign', chatbotId: remote })).status).toBe(404);
      const r = await source('POST', '', { name: 'Scoped knowledge', chatbotId: publicBot });
      expect(r.status).toBe(201);
      const path = '/' + (await r.json()).id;
      expect((await source('PATCH', path, { name: 'Foreign', chatbotId: remote })).status).toBe(
        404
      );
      expect((await (await source('PATCH', path, { name: 'Renamed' })).json()).chatbot_id).toBe(
        publicBot
      );
      expect(
        (await (await source('PATCH', path, { name: 'Shared', chatbotId: null })).json()).chatbot_id
      ).toBeNull();
      expect((await source('DELETE', path)).status).toBe(204);
      expect((await source('DELETE', path)).status).toBe(404);
    } finally {
      await db.withTenantScope({ tenantId: other, userId: owner }, (c) =>
        c.query('DELETE FROM chatbots WHERE id=$1', [remote])
      );
    }
  });
  it('serializes competing instruction publications and rolls back by publishing a new revision', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const headers = { cookie: 'session=' + session!.token + '; csrf=rev', 'x-csrf-token': 'rev' };
    const bot = crypto.randomUUID();
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        "INSERT INTO chatbots(id,tenant_id,name,instructions) VALUES($1,app_tenant_id(),'Revision fixture','Original instructions')",
        [bot]
      )
    );
    const uri = (workspace: string) =>
      '/v1/tenants/' + workspace + '/chatbots/' + bot + '/revisions';
    const publish = (data: unknown) =>
      handler(request(uri(tenant), { method: 'POST', headers, body: JSON.stringify(data) }));
    try {
      expect((await handler(request(uri(other), { headers }))).status).toBe(403);
      expect((await handler(request(uri(tenant)))).status).toBe(401);
      expect(
        (
          await handler(
            request(uri(tenant), {
              method: 'POST',
              headers: { cookie: headers.cookie },
              body: '{}'
            })
          )
        ).status
      ).toBe(403);
      const attempts = await Promise.all(
        ['New instructions', 'Competing instructions'].map((instructions) =>
          publish({ instructions, expectedRevision: 1 })
        )
      );
      expect(attempts.map((r) => r.status).sort()).toEqual([201, 409]);
      expect((await publish({ expectedRevision: 2, restoreRevision: 99 })).status).toBe(404);
      expect((await publish({ expectedRevision: 2, restoreRevision: 1 })).status).toBe(201);
      const versions = await (await handler(request(uri(tenant), { headers }))).json();
      expect(versions.versions.map((v: { revision: number }) => v.revision)).toEqual([3, 2, 1]);
      expect(versions.versions[0].instructions).toBe('Original instructions');
      await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
        expect(
          (await c.query('SELECT instructions FROM chatbots WHERE id=$1', [bot])).rows[0]
            ?.instructions
        ).toBe('Original instructions');
        expect(
          (
            await c.query(
              "SELECT id FROM audit_logs WHERE target_id=$1 AND action='agent.instructions_published'",
              [bot]
            )
          ).rows
        ).toHaveLength(1);
        expect(
          (
            await c.query(
              "SELECT id FROM audit_logs WHERE target_id=$1 AND action='agent.configuration_restored'",
              [bot]
            )
          ).rows
        ).toHaveLength(1);
      });
      expect(
        await db.withTenantScope(
          { tenantId: other, userId: owner },
          async (c) =>
            (await c.query('SELECT revision FROM agent_revisions WHERE chatbot_id=$1', [bot])).rows
        )
      ).toEqual([]);
    } finally {
      await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
        c.query('DELETE FROM chatbots WHERE id=$1', [bot])
      );
    }
  });
  it('snapshots full assistant settings and restores earlier full versions', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const headers = {
      cookie: 'session=' + session!.token + '; csrf=snapshot',
      'x-csrf-token': 'snapshot'
    };
    const bot = crypto.randomUUID();
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        "INSERT INTO chatbots(id,tenant_id,name,instructions,welcome_message,language,response_style) VALUES($1,app_tenant_id(),'Snapshot fixture','Original instructions','Welcome A','en','professional')",
        [bot]
      )
    );
    const revisionsPath = `/v1/tenants/${tenant}/chatbots/${bot}/revisions`;
    const publish = (data: unknown) =>
      handler(request(revisionsPath, { method: 'POST', headers, body: JSON.stringify(data) }));
    const update = (data: unknown) =>
      handler(
        request(`/v1/tenants/${tenant}/chatbots/${bot}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify(data)
        })
      );
    try {
      const settings = await update({
        welcomeMessage: 'Welcome B',
        language: 'fr',
        responseStyle: 'technical',
        workspaceMemoryEnabled: true,
        allowedDomains: ['https://assistant.example']
      });
      expect(settings.status).toBe(200);
      const firstChange = await (await handler(request(revisionsPath, { headers }))).json();
      expect(firstChange.versions[0]).toMatchObject({
        revision: 2,
        configuration: {
          instructions: 'Original instructions',
          welcomeMessage: 'Welcome B',
          language: 'fr',
          responseStyle: 'technical',
          workspaceMemoryEnabled: true
        },
        chat_provider: 'Workspace default'
      });
      expect(firstChange.versions[0].configuration).not.toHaveProperty('secret');

      expect((await publish({ expectedRevision: 2, instructions: 'Instructions C' })).status).toBe(
        201
      );
      expect((await publish({ expectedRevision: 3, restoreRevision: 2 })).status).toBe(201);
      await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
        expect(
          (
            await c.query(
              'SELECT instructions,welcome_message,language,response_style,workspace_memory_enabled FROM chatbots WHERE id=$1',
              [bot]
            )
          ).rows[0]
        ).toMatchObject({
          instructions: 'Original instructions',
          welcome_message: 'Welcome B',
          language: 'fr',
          response_style: 'technical',
          workspace_memory_enabled: true
        });
      });
      expect((await publish({ expectedRevision: 4, instructions: 'Instructions C' })).status).toBe(
        201
      );
      expect((await publish({ expectedRevision: 5, restoreRevision: 1 })).status).toBe(201);
      await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
        expect(
          (
            await c.query(
              'SELECT instructions,welcome_message,language,response_style,workspace_memory_enabled FROM chatbots WHERE id=$1',
              [bot]
            )
          ).rows[0]
        ).toMatchObject({
          instructions: 'Original instructions',
          welcome_message: 'Welcome A',
          language: 'en',
          response_style: 'professional',
          workspace_memory_enabled: false
        });
        expect(
          (
            await c.query(
              "SELECT id FROM audit_logs WHERE target_id=$1 AND action='agent.configuration_restored'",
              [bot]
            )
          ).rows
        ).toHaveLength(2);
      });
    } finally {
      await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
        c.query('DELETE FROM chatbots WHERE id=$1', [bot])
      );
    }
  });
  it('persists owner-scoped instruction drafts, rejects stale writes and clears a draft on publish', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const headers = {
      cookie: 'session=' + session!.token + '; csrf=draft',
      'x-csrf-token': 'draft'
    };
    const bot = crypto.randomUUID();
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        "INSERT INTO chatbots(id,tenant_id,name,instructions) VALUES($1,app_tenant_id(),'Draft fixture','Published instructions')",
        [bot]
      )
    );
    const path = '/v1/tenants/' + tenant + '/chatbots/' + bot + '/revisions';
    const draftPath = path + '/draft';
    const readDraft = () => handler(request(draftPath, { headers }));
    const saveDraft = (expectedRevision: number, instructions: string) =>
      handler(
        request(draftPath, {
          method: 'POST',
          headers,
          body: JSON.stringify({ expectedRevision, instructions })
        })
      );
    try {
      expect((await readDraft()).status).toBe(200);
      expect(await (await readDraft()).json()).toBeNull();
      expect(
        (
          await handler(
            request('/v1/tenants/' + other + '/chatbots/' + bot + '/revisions/draft', { headers })
          )
        ).status
      ).toBe(403);
      expect(
        (
          await handler(
            request(draftPath, { method: 'POST', headers: { cookie: headers.cookie }, body: '{}' })
          )
        ).status
      ).toBe(403);
      const created = await saveDraft(0, 'Unpublished safe draft');
      expect(created.status).toBe(201);
      expect((await created.json()).revision).toBe(1);
      expect((await saveDraft(0, 'Stale overwrite')).status).toBe(409);
      const updated = await saveDraft(1, 'Revised safe draft');
      expect(updated.status).toBe(201);
      expect((await updated.json()).revision).toBe(2);
      const published = await handler(
        request(path, {
          method: 'POST',
          headers,
          body: JSON.stringify({ expectedRevision: 1, instructions: 'Published safe draft' })
        })
      );
      expect(published.status).toBe(201);
      expect(await (await readDraft()).json()).toBeNull();
      await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
        expect(
          (await c.query('SELECT instructions FROM chatbots WHERE id=$1', [bot])).rows[0]
            ?.instructions
        ).toBe('Published safe draft');
        expect(
          (await c.query('SELECT * FROM agent_instruction_drafts WHERE chatbot_id=$1', [bot])).rows
        ).toEqual([]);
      });
    } finally {
      await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
        c.query('DELETE FROM chatbots WHERE id=$1', [bot])
      );
    }
  });
  it('persists owner chatbot setting edits and denies a foreign workspace', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const headers = {
      cookie: 'session=' + session!.token + '; csrf=settings',
      'x-csrf-token': 'settings'
    };
    const bot = crypto.randomUUID();
    const chatProviderId = crypto.randomUUID();
    const embeddingProviderId = crypto.randomUUID();
    const foreignProviderId = crypto.randomUUID();
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      Promise.all([
        c.query(
          "INSERT INTO chatbots(id,tenant_id,name,welcome_message,language) VALUES($1,app_tenant_id(),'Editable fixture','Original welcome','en')",
          [bot]
        ),
        c.query(
          "INSERT INTO provider_credentials(id,tenant_id,kind,provider,model,encrypted_secret,encryption_key_id) VALUES($1,app_tenant_id(),'chat','gemini','tenant-chat-model',decode('00','hex'),'test'),($2,app_tenant_id(),'embedding','openai','tenant-embedding-model',decode('00','hex'),'test')",
          [chatProviderId, embeddingProviderId]
        )
      ])
    );
    await db.withTenantScope({ tenantId: other, userId: owner }, (c) =>
      c.query(
        "INSERT INTO provider_credentials(id,tenant_id,kind,provider,model,encrypted_secret,encryption_key_id) VALUES($1,app_tenant_id(),'chat','gemini','foreign-chat-model',decode('00','hex'),'test')",
        [foreignProviderId]
      )
    );
    const path = '/v1/tenants/' + tenant + '/chatbots/' + bot;
    const payload = {
      name: 'Updated assistant',
      welcomeMessage: 'Updated greeting',
      language: 'fr',
      responseStyle: 'concise'
    };
    try {
      expect(
        (
          await handler(
            request(path, {
              method: 'PATCH',
              headers,
              body: JSON.stringify({ ...payload, responseStyle: 'ignore safety' })
            })
          )
        ).status
      ).toBe(400);
      expect(
        (
          await handler(
            request(path, {
              method: 'PATCH',
              headers,
              body: JSON.stringify({ chatProviderCredentialId: 'invalid' })
            })
          )
        ).status
      ).toBe(400);
      for (const invalidProviderId of [embeddingProviderId, foreignProviderId])
        expect(
          (
            await handler(
              request(path, {
                method: 'PATCH',
                headers,
                body: JSON.stringify({ chatProviderCredentialId: invalidProviderId })
              })
            )
          ).status
        ).toBe(422);
      expect(
        (
          await handler(
            request(path, { method: 'PATCH', headers, body: JSON.stringify({ name: ' ' }) })
          )
        ).status
      ).toBe(400);
      expect(
        (
          await handler(
            request(path, {
              method: 'PATCH',
              headers,
              body: JSON.stringify({ welcomeMessage: 'x'.repeat(501) })
            })
          )
        ).status
      ).toBe(400);
      expect(
        (
          await handler(
            request(path, {
              method: 'PATCH',
              headers,
              body: JSON.stringify({ language: 'not a locale' })
            })
          )
        ).status
      ).toBe(400);
      expect(
        (
          await handler(
            request('/v1/tenants/' + other + '/chatbots/' + bot, {
              method: 'PATCH',
              headers,
              body: JSON.stringify(payload)
            })
          )
        ).status
      ).toBe(403);
      expect(
        (
          await handler(
            request(path, {
              method: 'PATCH',
              headers,
              body: JSON.stringify({ ...payload, chatProviderCredentialId: chatProviderId })
            })
          )
        ).status
      ).toBe(200);
      expect(
        (
          await handler(
            request(`/v1/tenants/${tenant}/providers/${chatProviderId}`, {
              method: 'DELETE',
              headers
            })
          )
        ).status
      ).toBe(409);
      await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
        expect(
          (
            await c.query(
              'SELECT name,welcome_message,language,response_style,chat_provider_credential_id FROM chatbots WHERE id=$1',
              [bot]
            )
          ).rows[0]
        ).toEqual({
          name: payload.name,
          welcome_message: payload.welcomeMessage,
          language: payload.language,
          response_style: payload.responseStyle,
          chat_provider_credential_id: chatProviderId
        });
      });
      const member = crypto.randomUUID();
      const memberSession = crypto.randomUUID();
      const memberCsrf = crypto.randomUUID();
      await db.query(
        "INSERT INTO users(id,email,password_hash,status) VALUES($1,$2,'unused','active')",
        [member, member + '@example.invalid']
      );
      await db.query(
        "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '10 minutes')",
        [member, hashToken(memberSession)]
      );
      await db.withTenantScope({ tenantId: tenant, userId: member }, (c) =>
        c.query(
          "INSERT INTO tenant_memberships(tenant_id,user_id,role,status) VALUES(app_tenant_id(),$1,'client_member','active')",
          [member]
        )
      );
      try {
        expect(
          (
            await handler(
              request(path, {
                method: 'PATCH',
                headers: {
                  cookie: `session=${memberSession}; csrf=${memberCsrf}`,
                  'x-csrf-token': memberCsrf
                },
                body: JSON.stringify({ chatProviderCredentialId: chatProviderId })
              })
            )
          ).status
        ).toBe(403);
      } finally {
        await db.query('DELETE FROM sessions WHERE user_id=$1', [member]);
        await db.withTenantScope({ tenantId: tenant, userId: member }, async (c) => {
          await c.query('DELETE FROM tenant_memberships WHERE user_id=$1', [member]);
          await c.query('DELETE FROM users WHERE id=$1', [member]);
        });
      }
      expect(
        (
          await handler(
            request(path, {
              method: 'PATCH',
              headers,
              body: JSON.stringify({ chatProviderCredentialId: null })
            })
          )
        ).status
      ).toBe(200);
      expect(
        (
          await handler(
            request(`/v1/tenants/${tenant}/providers/${chatProviderId}`, {
              method: 'DELETE',
              headers
            })
          )
        ).status
      ).toBe(204);
    } finally {
      await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
        (async () => {
          await c.query('DELETE FROM chatbots WHERE id=$1', [bot]);
          await c.query('DELETE FROM provider_credentials WHERE id=ANY($1::uuid[])', [
            [chatProviderId, embeddingProviderId]
          ]);
        })()
      );
      await db.withTenantScope({ tenantId: other, userId: owner }, (c) =>
        c.query('DELETE FROM provider_credentials WHERE id=$1', [foreignProviderId])
      );
    }
  });
  it('preserves first setup observations after deletion and isolates milestone access', async () => {
    const auth = new AuthenticationService(db);
    const registration = await auth.register(
      crypto.randomUUID() + '@example.invalid',
      crypto.randomUUID(),
      'Setup history'
    );
    const principal = (await auth.principal(registration!.token))!;
    const workspace = [...principal.memberships.keys()][0]!;
    const scope = { tenantId: workspace, userId: principal.userId };
    const load = async () =>
      (
        await handler(
          request('/v1/tenants/' + workspace + '/workspace', {
            headers: { cookie: 'session=' + registration!.token }
          })
        )
      ).json();
    expect((await load()).milestones).toEqual([]);
    const id = crypto.randomUUID();
    await db.withTenantScope(scope, (c) =>
      c.query(
        "INSERT INTO documents(id,tenant_id,storage_key,filename,mime_type,byte_size,error_code) VALUES($1,app_tenant_id(),$1::uuid::text,'pending.txt','text/plain',1,'UPLOAD_INCOMPLETE')",
        [id]
      )
    );
    expect(await load()).toMatchObject({ onboarding: { upload: false }, milestones: [] });
    await db.withTenantScope(scope, async (c) => {
      await c.query('UPDATE documents SET error_code=NULL WHERE id=$1', [id]);
      await c.query(
        "INSERT INTO usage_records(tenant_id,kind,outcome,provider,model) VALUES(app_tenant_id(),'chat','failed','fixture','chat')"
      );
    });
    const first = (await load()).milestones;
    expect(first).toEqual([{ step: 'upload', at: expect.any(String) }]);
    await db.withTenantScope(scope, async (c) => {
      await c.query('DELETE FROM documents WHERE id=$1', [id]);
      await c.query(
        "INSERT INTO usage_records(tenant_id,kind,outcome,provider,model) SELECT app_tenant_id(),'chat','succeeded','fixture','chat' FROM generate_series(1,2)"
      );
    });
    expect(await load()).toMatchObject({
      onboarding: { upload: false, answered: true },
      milestones: [first[0], { step: 'answered', at: expect.any(String) }]
    });
    expect(
      (
        await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
          c.query('SELECT step FROM workspace_milestones WHERE tenant_id=$1', [workspace])
        )
      ).rows
    ).toEqual([]);
    await expect(
      db.withTenantScope(scope, (c) =>
        c.query('DELETE FROM workspace_milestones WHERE tenant_id=app_tenant_id()')
      )
    ).rejects.toMatchObject({ code: '42501' });
  });
  it('returns the permanent workspace reference and setup evidence only to an authorized session', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const headers = { cookie: 'session=' + session!.token };
    const path = '/v1/tenants/' + tenant + '/workspace';
    expect((await handler(request(path))).status).toBe(401);
    expect(
      (await handler(request('/v1/tenants/' + other + '/workspace', { headers }))).status
    ).toBe(403);
    const result = await handler(request(path, { headers }));
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      customerId: 'CUS-' + tenant.toUpperCase(),
      onboarding: { chatbot: true, allowedWebsite: true },
      milestones: expect.arrayContaining([
        expect.objectContaining({ step: 'chatbot', at: expect.any(String) }),
        expect.objectContaining({ step: 'allowedWebsite', at: expect.any(String) })
      ]),
      name: 'HTTP'
    });
    expect(
      (await handler(request(path, { headers: { cookie: 'session=CUS-' + tenant.toUpperCase() } })))
        .status
    ).toBe(401);
  });
  it('persists isolated support cases, records replies once and gates staff transitions', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const base = '/v1/tenants/' + tenant + '/support-tickets';
    const headers = {
      cookie: 'session=' + session!.token + '; csrf=ticket',
      'x-csrf-token': 'ticket',
      'x-forwarded-for': crypto.randomUUID()
    };
    const send = (path: string, input: unknown) =>
      handler(request(path, { headers, method: 'POST', body: JSON.stringify(input) }));
    const input = {
      requestId: crypto.randomUUID(),
      subject: 'Indexing help',
      description: 'Please review my indexing status',
      category: 'technical'
    };
    expect((await handler(request(base))).status).toBe(401);
    expect(
      (
        await handler(
          request(base, {
            method: 'POST',
            headers: { cookie: headers.cookie },
            body: JSON.stringify(input)
          })
        )
      ).status
    ).toBe(403);
    expect((await send(base, { ...input, subject: '' })).status).toBe(400);
    const results = await Promise.all([send(base, input), send(base, input)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    const id = (await results[0]!.json()).id,
      detail = base + '/' + id;
    expect((await send(base, { ...input, subject: 'Changed' })).status).toBe(409);
    expect(
      (await handler(request('/v1/tenants/' + other + '/support-tickets/' + id, { headers })))
        .status
    ).toBe(403);
    await db.withTenantScope({ tenantId: other, userId: owner }, async (c) =>
      expect((await c.query('SELECT id FROM support_tickets WHERE id=$1', [id])).rows).toHaveLength(
        0
      )
    );
    const triage = { priority: 'high', department: 'engineering', assignment: 'take', revision: 0 };
    expect((await send(detail + '/triage', triage)).status).toBe(403);
    expect((await send(detail + '/feedback', { rating: 4, comment: '' })).status).toBe(409);
    const adminEmail = crypto.randomUUID() + '@example.invalid',
      pwd = crypto.randomUUID();
    await db.query(
      "INSERT INTO users(email,password_hash,status,is_super_admin) VALUES($1,$2,'active',true)",
      [adminEmail, await hashPassword(pwd)]
    );
    const staff = await new AuthenticationService(db).login(adminEmail, pwd);
    const route = () =>
      handler(
        request(detail + '/triage', {
          method: 'POST',
          headers: { ...headers, cookie: 'session=' + staff!.token + '; csrf=ticket' },
          body: JSON.stringify(triage)
        })
      );
    expect((await Promise.all([route(), route()])).map((r) => r.status).sort()).toEqual([200, 409]);
    const assign = (operator: string) =>
      handler(
        request(detail + '/triage', {
          method: 'POST',
          headers: { ...headers, cookie: 'session=' + staff!.token + '; csrf=ticket' },
          body: JSON.stringify({ ...triage, revision: 1, assignment: 'assign', operator })
        })
      );
    expect((await assign('http-owner@example.invalid')).status).toBe(409);
    const colleague = crypto.randomUUID() + '@example.invalid';
    await db.query(
      "INSERT INTO users(email,password_hash,status,is_super_admin) VALUES($1,$2,'active',true)",
      [colleague, await hashPassword(crypto.randomUUID())]
    );
    expect((await assign(colleague)).status).toBe(200);
    expect((await assign(adminEmail)).status).toBe(409);
    const routed = await (
      await handler(request(detail, { headers: { cookie: 'session=' + staff!.token } }))
    ).json();
    expect(routed.operator).toBe(colleague);
    expect(await (await handler(request(detail, { headers }))).json()).not.toHaveProperty(
      'operator'
    );
    const update = {
      requestId: crypto.randomUUID(),
      message: 'Please escalate',
      expectedStatus: 'open',
      status: 'escalated'
    };
    expect((await send(detail, { ...update, status: 'resolved' })).status).toBe(403);
    expect((await send(detail, update)).status).toBe(201);
    expect((await send(detail, update)).status).toBe(200);
    expect(
      (await send(detail, { ...update, requestId: crypto.randomUUID(), status: 'closed' })).status
    ).toBe(409);
    const saved = await (await handler(request(detail, { headers }))).json();
    expect(saved.ticket.status).toBe('escalated');
    expect(saved.updates).toHaveLength(1);
    expect(saved.updates[0]).toMatchObject({ message: 'Please escalate', actor_kind: 'customer' });
    expect(
      (
        await send(detail, {
          ...update,
          requestId: crypto.randomUUID(),
          expectedStatus: 'escalated',
          status: 'closed'
        })
      ).status
    ).toBe(201);
    expect(
      (await send(detail, { ...update, requestId: crypto.randomUUID(), expectedStatus: 'closed' }))
        .status
    ).toBe(409);
    const feedback = { rating: 5, comment: 'Resolved' };
    expect((await send(detail + '/feedback', feedback)).status).toBe(201);
    expect((await send(detail + '/feedback', feedback)).status).toBe(200);
    expect((await send(detail + '/feedback', { ...feedback, rating: 1 })).status).toBe(409);
    const view = await (await handler(request(detail, { headers }))).json();
    expect(view.feedback).toHaveLength(1);
    expect(view.ticket.priority).toBe('high');
  });
  it('links only live product revisions to the approved tenant case and hides obsolete guidance', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const base = '/v1/tenants/' + tenant + '/support-tickets';
    const headers = {
      cookie: 'session=' + session!.token + '; csrf=ticket',
      'x-csrf-token': 'ticket',
      'x-forwarded-for': crypto.randomUUID()
    };

    const staffEmail = crypto.randomUUID() + '@example.invalid',
      pwd = crypto.randomUUID();
    await db.query('INSERT INTO users(email,password_hash,is_super_admin) VALUES($1,$2,true)', [
      staffEmail,
      await hashPassword(pwd)
    ]);
    const staff = await new AuthenticationService(db).login(staffEmail, pwd);
    const post = (
      path: string,
      data: unknown,
      h = { ...headers, cookie: 'session=' + staff!.token + '; csrf=ticket' }
    ) => handler(request(path, { method: 'POST', headers: h, body: JSON.stringify(data) }));
    const opened = await post(
      base,
      {
        requestId: crypto.randomUUID(),
        subject: 'Ticket guide',
        category: 'technical',
        description: 'Which revision?'
      },
      headers
    );
    expect(opened.status).toBe(201);
    const id = (await opened.json()).id,
      detail = base + '/' + id,
      path = detail + '/guide';
    const slug = crypto.randomUUID();
    const edit = (revision: number, state: string) =>
      post('/v1/admin/product-knowledge', {
        slug,
        revision,
        state,
        category: 'guide',
        title: 'Revision ' + (revision + 1),
        body: 'Guide content'
      });
    const view = async () => (await (await handler(request(detail, { headers }))).json()).guides;
    expect((await edit(0, 'draft')).status).toBe(201);
    expect((await post(path, { slug, revision: 1 })).status).toBe(409);
    expect((await edit(1, 'published')).status).toBe(201);
    const input = { slug, revision: 2 };
    expect((await post(path, input, headers)).status).toBe(403);
    expect((await post(path.replace(tenant, other), input)).status).toBe(404);
    expect(
      (await Promise.all([post(path, input), post(path, input)])).map((r) => r.status).sort()
    ).toEqual([200, 201]);
    expect(await view()).toMatchObject([{ slug, revision: 2, title: 'Revision 2' }]);
    const history = (await (await handler(request(detail, { headers }))).json()).activity;
    expect(history[0].action).toBe('support.guide_linked');
    expect(Object.keys(history[0]).sort()).toEqual(['action', 'created_at']);
    await db.withTenantScope({ tenantId: other, userId: owner }, async (c) => {
      expect(
        (await c.query('SELECT 1 FROM support_case_guides WHERE ticket_id=$1', [id])).rows
      ).toHaveLength(0);
    });
    expect((await edit(2, 'draft')).status).toBe(201);
    expect(await view()).toHaveLength(1);
    expect((await edit(3, 'published')).status).toBe(201);
    expect(await view()).toEqual([]);
    expect((await post(path, input)).status).toBe(409);
    expect((await post(path, { slug, revision: 4 })).status).toBe(201);
    expect((await edit(4, 'withdrawn')).status).toBe(201);
    expect(await view()).toEqual([]);
    await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
      expect(
        (
          await c.query(
            "SELECT 1 FROM audit_logs WHERE action='support.guide_linked' AND target_id=$1",
            [id]
          )
        ).rows
      ).toHaveLength(2);
    });
  });
  it('restricts escalation to one approved unchanged ticket under concurrent redemption', async () => {
    const auth = new AuthenticationService(db);
    const user = await auth.register(
      crypto.randomUUID() + '@example.invalid',
      crypto.randomUUID(),
      'Delegated reads'
    );
    const principal = (await auth.principal(user!.token))!;
    const workspace = [...principal.memberships.keys()][0]!;
    const scope = { tenantId: workspace, userId: principal.userId };
    const email = crypto.randomUUID() + '@example.invalid',
      password = crypto.randomUUID();
    await db.query('INSERT INTO users(email,password_hash,is_super_admin) VALUES($1,$2,true)', [
      email,
      await hashPassword(password)
    ]);
    const admin = (await auth.login(email, password))!;
    const manage = (op: string, data?: unknown, actor = user!) =>
      handler(
        request('/v1/tenants/' + workspace + '/support-access/' + op, {
          headers: { cookie: 'session=' + actor.token + '; csrf=x', 'x-csrf-token': 'x' },
          ...(data ? { method: 'POST', body: JSON.stringify(data) } : {})
        })
      );

    const purpose = 'tickets:escalate';
    const issued = await manage('agents', { name: 'Escalation service', scope: purpose }, admin);
    expect(issued.status).toBe(201);
    const agent = await issued.json();
    const ticket = await db.withTenantScope(
      scope,
      async (c) =>
        (
          await c.query(
            "INSERT INTO support_tickets(tenant_id,opened_by,request_id,subject,description,category) VALUES(app_tenant_id(),app_user_id(),gen_random_uuid(),'Case','Private','technical') RETURNING id,updated_at::text AS revision"
          )
        ).rows[0]
    );
    if (!ticket) throw Error('Missing escalation fixture');
    const grant = {
      agentId: agent.id,
      consent: true,
      purpose,
      ticketId: ticket.id,
      revision: ticket.revision
    };
    expect((await manage('grant', { ...grant, consent: false })).status).toBe(400);
    expect((await manage('grant', { ...grant, ticketId: crypto.randomUUID() })).status).toBe(409);
    expect((await manage('grant', grant, admin)).status).toBe(403);
    const issue = async () => {
      const r = await manage('grant', grant);
      expect(r.status).toBe(201);
      return (await r.json()).verificationToken;
    };
    const call = (verificationToken: string, id = workspace, extra = {}, op = 'tickets/escalate') =>
      handler(
        request('/v1/agents/customers/CUS-' + id + '/' + op, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + agent.credential, 'x-forwarded-for': workspace },
          body: JSON.stringify({ verificationToken, ...extra })
        })
      );
    const stale = await issue();
    await db.withTenantScope(scope, async (c) => {
      await c.query(
        'UPDATE support_tickets SET updated_at=clock_timestamp() WHERE tenant_id=app_tenant_id() AND id=$1',
        [ticket.id]
      );
    });
    expect((await call(stale)).status).toBe(409);
    expect((await manage('grant', grant)).status).toBe(409);
    const current = await db.withTenantScope(
      scope,
      async (c) =>
        (
          await c.query(
            'SELECT updated_at::text AS revision FROM support_tickets WHERE tenant_id=app_tenant_id() AND id=$1',
            [ticket.id]
          )
        ).rows[0]
    );
    if (!current) throw Error('Missing updated escalation fixture');
    grant.revision = current.revision;
    const key = await issue();
    expect((await call(key, crypto.randomUUID())).status).toBe(403);
    expect((await call(key, workspace, { ticketId: ticket.id })).status).toBe(403);
    expect((await call(key, workspace, {}, 'tickets')).status).toBe(403);
    const results = await Promise.all([call(key), call(key)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 403]);
    expect(await results.find((r) => r.status === 201)!.json()).toEqual({
      ticketId: ticket.id,
      status: 'escalated'
    });
    expect((await call(key)).status).toBe(403);
    await db.withTenantScope(scope, async (c) => {
      expect(
        (
          await c.query(
            'SELECT status FROM support_updates WHERE tenant_id=app_tenant_id() AND ticket_id=$1',
            [ticket.id]
          )
        ).rows
      ).toEqual([{ status: 'escalated' }]);
      expect(
        (
          await c.query(
            "SELECT action FROM audit_logs WHERE tenant_id=app_tenant_id() AND action IN ('support.escalated','support_agent.ticket_escalated')"
          )
        ).rows
      ).toHaveLength(2);
    });
  });
  it('isolates delegated invoice, ticket and health projections and revokes outstanding reads after reload', async () => {
    const auth = new AuthenticationService(db);
    const user = await auth.register(
      crypto.randomUUID() + '@example.invalid',
      crypto.randomUUID(),
      'Delegated reads'
    );
    const principal = (await auth.principal(user!.token))!;
    const workspace = [...principal.memberships.keys()][0]!;
    const scope = { tenantId: workspace, userId: principal.userId };
    const email = crypto.randomUUID() + '@example.invalid',
      password = crypto.randomUUID();
    await db.query('INSERT INTO users(email,password_hash,is_super_admin) VALUES($1,$2,true)', [
      email,
      await hashPassword(password)
    ]);
    const admin = (await auth.login(email, password))!;
    const manage = (op: string, data?: unknown, actor = user!) =>
      handler(
        request('/v1/tenants/' + workspace + '/support-access/' + op, {
          headers: { cookie: 'session=' + actor.token + '; csrf=x', 'x-csrf-token': 'x' },
          ...(data ? { method: 'POST', body: JSON.stringify(data) } : {})
        })
      );
    await db.withTenantScope(scope, async (c) => {
      await c.query(
        "INSERT INTO invoices(tenant_id,status,amount_cents,notes) VALUES(app_tenant_id(),'open',123,'private note')"
      );
      await c.query(
        "INSERT INTO support_tickets(tenant_id,opened_by,request_id,subject,description,category) SELECT app_tenant_id(),app_user_id(),gen_random_uuid(),'private subject','private thread','technical' FROM generate_series(1,21)"
      );
    });
    for (const domain of ['billing', 'tickets', 'health']) {
      const purpose = domain + ':read';
      const created = await manage('agents', { name: domain, scope: purpose }, admin);
      expect(created.status).toBe(201);
      const agent = await created.json();
      const consent = { agentId: agent.id, consent: true, purpose };
      expect((await manage('grant', { ...consent, purpose: 'account:read' })).status).toBe(404);
      const issue = async () => {
        const r = await manage('grant', consent);
        expect(r.status).toBe(201);
        return r.json();
      };
      const read = (token: string, extra = {}, target = workspace, op = domain) =>
        handler(
          request('/v1/agents/customers/CUS-' + target + '/' + op, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + agent.credential, 'x-forwarded-for': workspace },
            body: JSON.stringify({ verificationToken: token, ...extra })
          })
        );
      const first = await issue();
      const pending = await (await manage('grants')).json();
      expect(pending).toMatchObject([{ id: first.grantId, purpose, agent_id: agent.id }]);
      expect(Object.keys(pending[0]).sort()).toEqual([
        'agent_id',
        'expires_at',
        'id',
        'name',
        'purpose'
      ]);
      expect((await manage('revoke-grant', { grantId: first.grantId })).status).toBe(200);
      expect((await read(first.verificationToken)).status).toBe(403);
      const { verificationToken } = await issue();
      expect((await read(verificationToken, {}, other)).status).toBe(403);
      expect((await read(verificationToken, {}, workspace, 'account')).status).toBe(403);
      expect((await read(verificationToken, { page: 0 })).status).toBe(403);
      expect((await read(verificationToken, { tenantId: other })).status).toBe(403);
      const pair = await Promise.all([read(verificationToken), read(verificationToken)]);
      expect(pair.map((x) => x.status).sort()).toEqual([200, 403]);
      const data = await pair.find((x) => x.ok)!.json();
      const spec = JSON.parse(readFileSync('docs/agent-api.openapi.json', 'utf8'));
      const operation = spec.paths['/v1/agents/customers/{customerId}/' + domain].post;
      expect(operation.summary).toContain(purpose);
      const schema = operation.responses[200].content['application/json'].schema;
      expect(Object.keys(data).sort()).toEqual([...schema.required].sort());
      for (const entry of data.items ?? []) {
        expect(Object.keys(entry).sort()).toEqual(
          [...schema.properties.items.items.required].sort()
        );
      }
      expect(JSON.stringify(data)).not.toContain('private');
      if (domain === 'billing')
        expect(data).toMatchObject({
          items: [{ outstanding_cents: 123, currency: null }],
          hasNext: false
        });
      if (domain === 'health') expect(data).toMatchObject({ open_cases: '21', requests: '0' });
      if (domain === 'tickets') {
        expect(data.items).toHaveLength(20);
        expect(data.hasNext).toBe(true);
        const next = await (await read((await issue()).verificationToken, { page: 2 })).json();
        expect(next.items).toHaveLength(1);
        expect(next.hasNext).toBe(false);
        expect(data.items.map((x: { id: string }) => x.id)).not.toContain(next.items[0].id);
      }
      expect(await (await manage('grants')).json()).toEqual([]);
      const last = await issue();
      expect((await manage('revoke-agent', { agentId: agent.id }, admin)).status).toBe(200);
      expect((await read(last.verificationToken)).status).toBe(403);
    }
    const audit = await db.withTenantScope(scope, (c) =>
      c.query(
        "SELECT action FROM audit_logs WHERE tenant_id=app_tenant_id() AND action LIKE 'support_agent.%_read'"
      )
    );
    expect(audit.rows.map((row) => row.action).sort()).toEqual([
      'support_agent.billing_read',
      'support_agent.health_read',
      'support_agent.tickets_read',
      'support_agent.tickets_read'
    ]);
  }, 30000);
  it('restricts payment and capacity timelines to separate single-purpose grants', async () => {
    const auth = new AuthenticationService(db);
    const session = await auth.register(
      crypto.randomUUID() + '@example.invalid',
      crypto.randomUUID(),
      'Private finance'
    );
    const principal = (await auth.principal(session!.token))!;
    const workspace = [...principal.memberships.keys()][0]!;
    const scope = { tenantId: workspace, userId: principal.userId };
    const invoice = crypto.randomUUID();
    await db.withTenantScope(scope, async (c) => {
      await c.query(
        "INSERT INTO invoices(id,tenant_id,status,amount_cents) VALUES($1,app_tenant_id(),'open',250)",
        [invoice]
      );
      await c.query(
        "INSERT INTO payment_records(tenant_id,invoice_id,amount_cents,reference) VALUES(app_tenant_id(),$1,100,'private transfer')",
        [invoice]
      );
    });
    await db.withTenantScope(scope, (c) =>
      c.query(
        "INSERT INTO leads(tenant_id,name,email,consented_at,status,notes,follow_up) VALUES(app_tenant_id(),'Private lead','private@example.invalid',now(),'qualified','sensitive',current_date-1),(app_tenant_id(),'Closed',NULL,now(),'closed','sensitive',NULL)"
      )
    );
    for (const domain of ['payments', 'usage', 'crm']) {
      const key = randomBytes(32).toString('base64url');
      const grant = randomBytes(32).toString('base64url');
      await db.withTenantScope(scope, (c) =>
        c.query(
          `WITH a AS(INSERT INTO support_agents(tenant_id,name,scope,token_hash)
       VALUES(app_tenant_id(),'Delegated',$1,$2) RETURNING id)
       INSERT INTO support_grants(tenant_id,agent_id,granted_by,purpose,token_hash) SELECT app_tenant_id(),id,app_user_id(),$1,$3 FROM a`,
          [domain + ':read', hashToken(key), hashToken(grant)]
        )
      );
      const read = (id: string, op: string) =>
        handler(
          request('/v1/agents/customers/CUS-' + id + '/' + op, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + key, 'x-forwarded-for': workspace },
            body: JSON.stringify({ verificationToken: grant })
          })
        );
      expect((await read(other, domain)).status).toBe(403);
      expect((await read(workspace, 'billing')).status).toBe(403);
      if (domain !== 'crm') expect((await read(workspace, 'crm')).status).toBe(403);
      const result = await read(workspace, domain);
      expect(result.status).toBe(200);
      const data = await result.json();
      const spec = JSON.parse(readFileSync('docs/agent-api.openapi.json', 'utf8'));
      const schema =
        spec.paths['/v1/agents/customers/{customerId}/' + domain].post.responses[200].content[
          'application/json'
        ].schema;
      expect(Object.keys(data).sort()).toEqual([...schema.required].sort());
      if (domain === 'payments') {
        expect(data.items).toHaveLength(1);
        expect(data.items[0]).toEqual({
          id: expect.any(String),
          invoice_id: invoice,
          amount_cents: 100,
          currency: null,
          created_at: expect.any(String)
        });
      } else if (domain === 'crm') {
        expect(data).toEqual({
          total: '2',
          new: '0',
          contacted: '0',
          qualified: '1',
          closed: '1',
          due: '1',
          converted: '0'
        });
        expect(JSON.stringify(data)).not.toContain('sensitive');
      } else expect(data.resources).toHaveLength(5);
      expect((await read(workspace, domain)).status).toBe(403);
    }
  });
  it('requires scoped agent credentials and fresh owner consent for each external account read', async () => {
    const auth = new AuthenticationService(db);
    const session = await auth.login('http-owner@example.invalid', 'HTTP secure password');
    const adminId = crypto.randomUUID(),
      email = adminId + '@example.invalid',
      password = crypto.randomUUID();
    await db.query(
      "INSERT INTO users(id,email,password_hash,status,is_super_admin) VALUES($1,$2,$3,'active',true)",
      [adminId, email, await hashPassword(password)]
    );
    const admin = await auth.login(email, password);
    const manage = (who: string, op: string, v: unknown) =>
      handler(
        request('/v1/tenants/' + tenant + '/support-access/' + op, {
          method: 'POST',
          headers: { cookie: 'session=' + who + '; csrf=test', 'x-csrf-token': 'test' },
          body: JSON.stringify(v)
        })
      );
    const create = { name: 'Account support', scope: 'account:read' };
    expect((await manage(session!.token, 'agents', create)).status).toBe(403);
    const make = async () => {
      const r = await manage(admin!.token, 'agents', create);
      expect(r.status).toBe(201);
      return r.json();
    };
    const agent = await make(),
      alt = await make();
    const grant = async () => {
      const r = await manage(session!.token, 'grant', {
        agentId: agent.id,
        purpose: 'account:read',
        consent: true
      });
      expect(r.status).toBe(201);
      return r.json();
    };
    expect(
      (
        await manage(session!.token, 'grant', {
          agentId: agent.id,
          purpose: 'account:read',
          consent: false
        })
      ).status
    ).toBe(400);
    const read = (key: string, verificationToken: string, id = tenant) =>
      handler(
        request('/v1/agents/customers/CUS-' + id + '/account', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + key, 'x-forwarded-for': adminId },
          body: JSON.stringify({ verificationToken })
        })
      );
    const first = await grant();
    expect((await read(alt.credential, first.verificationToken)).status).toBe(403);
    expect((await read(agent.credential, first.verificationToken, other)).status).toBe(403);
    const pair = await Promise.all([
      read(agent.credential, first.verificationToken),
      read(agent.credential, first.verificationToken)
    ]);
    expect(pair.map((r) => r.status).sort()).toEqual([200, 403]);
    expect(await pair.find((r) => r.ok)!.json()).toMatchObject({
      customerId: 'CUS-' + tenant.toUpperCase()
    });
    const second = await grant();
    expect((await manage(session!.token, 'revoke-grant', { grantId: second.grantId })).status).toBe(
      200
    );
    expect((await read(agent.credential, second.verificationToken)).status).toBe(403);
    const third = await grant();
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        "INSERT INTO support_grants(tenant_id,agent_id,granted_by,purpose,token_hash,expires_at) VALUES(app_tenant_id(),$1,$2,'account:read',$3,now()-interval '1 second')",
        [agent.id, owner, hashToken('x'.repeat(43))]
      )
    );
    expect((await read(agent.credential, 'x'.repeat(43))).status).toBe(403);
    expect((await manage(admin!.token, 'revoke-agent', { agentId: agent.id })).status).toBe(200);
    expect((await read(agent.credential, third.verificationToken)).status).toBe(403);
    const rotate = { agentId: alt.id };
    expect((await manage(session!.token, 'rotate-agent', rotate)).status).toBe(403);
    expect(
      (await manage(admin!.token, 'rotate-agent', { ...rotate, scope: 'billing:read' })).status
    ).toBe(400);
    const issueFor = async (agentId: string) =>
      manage(session!.token, 'grant', { agentId, purpose: 'account:read', consent: true });
    const pending = await (await issueFor(alt.id)).json();
    const rotations = await Promise.all([
      manage(admin!.token, 'rotate-agent', rotate),
      manage(admin!.token, 'rotate-agent', rotate)
    ]);
    expect(rotations.map((x) => x.status).sort()).toEqual([201, 404]);
    const replacement = await rotations.find((x) => x.ok)!.json();
    expect(Date.parse(replacement.expiresAt)).toBeGreaterThan(Date.now());
    expect((await read(alt.credential, pending.verificationToken)).status).toBe(403);
    expect((await read(replacement.credential, pending.verificationToken)).status).toBe(403);
    const fresh = await (await issueFor(replacement.id)).json();
    expect((await read(alt.credential, fresh.verificationToken)).status).toBe(403);
    expect((await read(replacement.credential, fresh.verificationToken)).status).toBe(200);
    const expired = crypto.randomUUID(),
      expiredKey = randomBytes(32).toString('base64url');
    await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
      await c.query(
        "INSERT INTO support_agents(id,tenant_id,name,scope,token_hash,created_at,expires_at) VALUES($1,app_tenant_id(),'Expired','account:read',$2,now()-interval '2 hours',now()-interval '1 hour')",
        [expired, hashToken(expiredKey)]
      );
      await c.query(
        "INSERT INTO support_grants(tenant_id,agent_id,granted_by,purpose,token_hash) VALUES(app_tenant_id(),$1,$2,'account:read',$3)",
        [expired, owner, hashToken('z'.repeat(43))]
      );
    });
    expect((await issueFor(expired)).status).toBe(404);
    expect((await read(expiredKey, 'z'.repeat(43))).status).toBe(403);
    const directory = (page: string) =>
      handler(
        request('/v1/tenants/' + tenant + '/support-access/agents?page=' + page, {
          headers: { cookie: 'session=' + admin!.token }
        })
      );
    expect((await directory('0')).status).toBe(400);
    await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
      await c.query(
        "INSERT INTO support_agents(tenant_id,name,token_hash,scope) SELECT app_tenant_id(),'History',gen_random_uuid()::text,'account:read' FROM generate_series(1,101)"
      );
    });
    const firstPage = await (await directory('1')).json();
    const secondPage = await (await directory('2')).json();
    expect(firstPage).toHaveLength(100);
    expect(secondPage.length).toBeGreaterThan(0);
    expect(new Set([...firstPage, ...secondPage].map((row) => row.id)).size).toBe(
      100 + secondPage.length
    );
    expect(secondPage.some((row: { id: string }) => row.id === expired)).toBe(true);
    expect(JSON.stringify(secondPage)).not.toContain('token_hash');
  });
  it.each(['code', 'link'] as const)(
    'verifies the signed-in registered email once using %s and rejects an expired challenge',
    async (mode) => {
      const auth = new AuthenticationService(db),
        email = crypto.randomUUID() + '@example.invalid';
      const session = await auth.register(email, crypto.randomUUID(), 'Verification test');
      const principal = await auth.principal(session!.token),
        workspace = [...principal!.memberships.keys()][0]!;
      const scope = { userId: principal!.userId, tenantId: workspace };
      const send = (op: string, v: unknown, id = workspace) =>
        handler(
          request('/v1/tenants/' + id + '/email-verification/' + op, {
            method: 'POST',
            headers: {
              cookie: 'session=' + session!.token + '; csrf=proof',
              'x-csrf-token': 'proof'
            },
            body: JSON.stringify(v)
          })
        );
      async function issue() {
        const response = await send('request', {});
        expect(await response.json()).toEqual({ status: 'sent' });
        const msg = mail.outbox.at(-1)!;
        expect(msg.to).toBe(email);
        return mode === 'code'
          ? { code: msg.text.match(/\n(\d{6})\n/)![1] }
          : { link: msg.text.match(/#verifyEmail=([A-Za-z0-9_-]{43})/)![1] };
      }
      const expired = await issue();
      await db.withTenantScope(scope, (c) =>
        c.query(
          "UPDATE workspace_email_verification SET expires_at=now()-interval '1 second' WHERE user_id=app_user_id()"
        )
      );
      expect((await send('confirm', expired)).status).toBe(400);
      const current = await issue();
      expect((await send('confirm', current, other)).status).toBe(403);
      const tries = await Promise.all([send('confirm', current), send('confirm', current)]);
      expect(tries.map((r) => r.status).sort()).toEqual([200, 400]);
      const row = await db.withTenantScope(scope, (c) =>
        c.query(
          'SELECT otp_hash,link_hash,verified_at FROM workspace_email_verification WHERE user_id=app_user_id()'
        )
      );
      expect(row.rows[0]).toMatchObject({ otp_hash: null, link_hash: null });
      expect(row.rows[0]!.verified_at).toBeTruthy();
    }
  );
  it('compares only eligible published terms in the requested currency and interval', async () => {
    const email = crypto.randomUUID() + '@example.invalid',
      password = crypto.randomUUID();
    await db.query(
      "INSERT INTO users(email,password_hash,status,is_super_admin) VALUES($1,$2,'active',true)",
      [email, await hashPassword(password)]
    );
    const auth = new AuthenticationService(db),
      admin = await auth.login(email, password),
      session = await auth.login('http-owner@example.invalid', 'HTTP secure password');
    const headers = { cookie: 'session=' + admin!.token + '; csrf=plans', 'x-csrf-token': 'plans' };
    const priced = async (price: number, count: number) => {
      const r = await handler(
        request('/v1/admin/plans', {
          headers,
          method: 'POST',
          body: JSON.stringify({
            name: crypto.randomUUID(),
            billingInterval: 'yearly',
            currency: 'ISK',
            amountCents: price,
            limits: { chatbots: count }
          })
        })
      );
      expect(r.status).toBe(201);
      return r.json();
    };
    await priced(100, 0);
    const economical = await priced(150, 2);
    await priced(500, 5);
    const compare = (args: string, id = tenant) =>
      handler(
        request('/v1/tenants/' + id + '/plan-comparison?interval=yearly&currency=ISK' + args, {
          headers: { cookie: 'session=' + session!.token }
        })
      );
    const match = await (await compare('')).json();
    expect(match.recommendation.id).toBe(economical.id);
    expect(Number(match.measured.chatbots)).toBeGreaterThan(0);
    expect((await (await compare('&chatbots=15')).json()).decision).toBe('no_match');
    expect((await compare('&tokens=-1')).status).toBe(400);
    expect((await compare('', other)).status).toBe(403);
  });
  it('reports persisted bot diagnostics without exposing credentials or another tenant', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const get = (workspace: string, bot: string) =>
      handler(
        request('/v1/tenants/' + workspace + '/chatbots/' + bot + '/diagnostics', {
          headers: { cookie: 'session=' + session!.token }
        })
      );
    const r = await get(tenant, publicBot);
    expect(r.status).toBe(200);
    const data = await r.json();
    expect(data.chatbot.name).toBe('Public HTTP Bot');
    expect(data.documents.total).toBeGreaterThanOrEqual(0);
    expect(data.usage).toHaveProperty('last_answer_at');
    expect((await get(tenant, crypto.randomUUID())).status).toBe(404);
    expect((await get(other, publicBot)).status).toBe(403);
  });
  it('reports real per-chatbot request, token, cost and latency aggregates within the tenant', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const diagnosticBot = crypto.randomUUID();
    const scope = { tenantId: tenant, userId: owner };
    let usageIds: string[] = [];
    try {
      await db.withTenantScope(scope, async (c) => {
        await c.query(
          "INSERT INTO chatbots(id,tenant_id,name,is_active) VALUES($1,app_tenant_id(),'Analytics fixture',true)",
          [diagnosticBot]
        );
        const inserted = await c.query<{ id: string }>(
          `INSERT INTO usage_records(tenant_id,chatbot_id,kind,outcome,provider,model,input_tokens,output_tokens,estimated_cost_micros,duration_ms)
           VALUES(app_tenant_id(),$1,'chat','succeeded','fixture','fixture',12,8,1234,80),
                 (app_tenant_id(),$1,'embedding','failed','fixture','fixture',3,0,234,220)
           RETURNING id`,
          [diagnosticBot]
        );
        usageIds = inserted.rows.map((row) => row.id);
      });
      const response = await handler(
        request(`/v1/tenants/${tenant}/chatbots/${diagnosticBot}/diagnostics`, {
          headers: { cookie: 'session=' + session!.token }
        })
      );
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.usage).toMatchObject({
        requests_last_day: 2,
        tokens_last_day: '23',
        estimated_cost_micros_last_day: '1468',
        average_latency_ms_last_day: 150,
        latency_samples_last_day: 2,
        failed_last_day: 1,
        requests_last_30_days: 2,
        tokens_last_30_days: '23',
        estimated_cost_micros_last_30_days: '1468',
        average_latency_ms_last_30_days: 150,
        latency_samples_last_30_days: 2
      });
      const foreign = await handler(
        request(`/v1/tenants/${other}/chatbots/${diagnosticBot}/diagnostics`, {
          headers: { cookie: 'session=' + session!.token }
        })
      );
      expect(foreign.status).toBe(403);
    } finally {
      await db.withTenantScope(scope, async (c) => {
        if (usageIds.length)
          await c.query(
            'DELETE FROM usage_records WHERE tenant_id=app_tenant_id() AND id=ANY($1::uuid[])',
            [usageIds]
          );
        await c.query('DELETE FROM chatbots WHERE tenant_id=app_tenant_id() AND id=$1', [
          diagnosticBot
        ]);
      });
    }
  });
  it('rejects conflicting profile edits and keeps contact details out of external account summaries', async () => {
    const auth = new AuthenticationService(db),
      session = await auth.register(
        crypto.randomUUID() + '@example.invalid',
        crypto.randomUUID(),
        'Business profile'
      );
    const tenantId = [...(await auth.principal(session!.token))!.memberships.keys()][0]!;
    const headers = {
      cookie: 'session=' + session!.token + '; csrf=customer',
      'x-csrf-token': 'customer'
    };
    const edit = (data: unknown, id = tenantId) =>
      handler(
        request('/v1/tenants/' + id + '/customer-profile', {
          method: 'PATCH',
          headers,
          body: JSON.stringify(data)
        })
      );
    const profile = {
      businessName: 'Customer company',
      timeZone: 'Asia/Karachi',
      countryCode: 'PK',
      contactPhone: '+923001234567',
      industry: null,
      revision: 0
    };
    expect((await edit(profile, tenant)).status).toBe(403);
    expect((await edit({ ...profile, timeZone: 'Unknown/Zone' })).status).toBe(400);
    expect((await Promise.all([edit(profile), edit(profile)])).map((r) => r.status).sort()).toEqual(
      [200, 409]
    );
    const next = await edit({ ...profile, businessName: 'Revised business name', revision: 1 });
    expect((await next.json()).revision).toBe(2);
    const account = await handler(request('/v1/tenants/' + tenantId + '/workspace', { headers }));
    expect(await account.text()).not.toContain(profile.contactPhone);
  });
  it('attributes an explicitly consented referral exactly once without revealing customer identities', async () => {
    const auth = new AuthenticationService(db);
    const account = async () => {
      const session = await auth.register(
        crypto.randomUUID() + '@example.invalid',
        crypto.randomUUID(),
        'Referral workspace'
      );
      const tenantId = [...(await auth.principal(session!.token))!.memberships.keys()][0]!;
      return (op: string, value?: unknown) =>
        handler(
          request('/v1/tenants/' + tenantId + '/referrals/' + op, {
            method: value ? 'POST' : 'GET',
            headers: { cookie: 'session=' + session!.token + '; csrf=ref', 'x-csrf-token': 'ref' },
            ...(value ? { body: JSON.stringify(value) } : {})
          })
        );
    };
    const first = await account(),
      second = await account(),
      third = await account();
    const { code } = await (await first('issue', {})).json();
    expect(await (await first('issue', {})).json()).toEqual({ code });
    expect((await first('claim', { code, consent: true })).status).toBe(400);
    expect((await second('claim', { code, consent: false })).status).toBe(400);
    const claim = () => second('claim', { code, consent: true });
    expect((await Promise.all([claim(), claim()])).map((r) => r.status)).toEqual([200, 200]);
    expect(await (await first('summary')).json()).toEqual({ code, attributed: false, referred: 1 });
    const another = await (await third('issue', {})).json();
    expect((await second('claim', { code: another.code, consent: true })).status).toBe(409);
  });
  it('publishes versioned knowledge without leaking drafts, stale policies or customer account access', async () => {
    const auth = new AuthenticationService(db),
      email = crypto.randomUUID() + '@example.invalid',
      password = crypto.randomUUID(),
      slug = crypto.randomUUID();
    await db.query('INSERT INTO users(email,password_hash,is_super_admin) VALUES($1,$2,true)', [
      email,
      await hashPassword(password)
    ]);
    const admin = await auth.login(email, password),
      client = await auth.login('http-owner@example.invalid', 'HTTP secure password');
    const post = (path: string, body: unknown, token = admin!.token) =>
      handler(
        request(path, {
          method: 'POST',
          headers: { cookie: 'session=' + token + '; csrf=article', 'x-csrf-token': 'article' },
          body: JSON.stringify(body)
        })
      );
    const write = (revision: number, state: string, token = admin!.token) =>
      post(
        '/v1/admin/product-knowledge',
        {
          slug,
          revision,
          state,
          category: 'guide',
          title: 'Source guide',
          body: 'Revision ' + revision
        },
        token
      );
    const publishRead = () =>
      handler(
        request('/v1/product-knowledge?slug=' + slug, {
          headers: { cookie: 'session=' + client!.token }
        })
      );
    expect((await write(0, 'draft', client!.token)).status).toBe(403);
    expect((await write(0, 'draft')).status).toBe(201);
    expect((await publishRead()).status).toBe(404);
    expect(
      (await Promise.all([write(1, 'published'), write(1, 'published')]))
        .map((r) => r.status)
        .sort()
    ).toEqual([201, 409]);
    expect((await write(2, 'draft')).status).toBe(201);
    expect((await (await publishRead()).json()).revision).toBe(2);
    const provision = await post('/v1/tenants/' + tenant + '/support-access/agents', {
      name: 'Knowledge agent',
      scope: 'knowledge:read'
    });
    expect(provision.status).toBe(201);
    const agent = await provision.json(),
      read = (id = tenant) =>
        handler(
          request('/v1/agents/tenants/' + id + '/product-knowledge?slug=' + slug, {
            headers: { authorization: 'Bearer ' + agent.credential }
          })
        );
    expect((await (await read()).json()).body).toBe('Revision 1');
    expect((await read(other)).status).toBe(403);
    expect(
      (
        await post(
          '/v1/tenants/' + tenant + '/support-access/grant',
          { agentId: agent.id, purpose: 'account:read', consent: true },
          client!.token
        )
      ).status
    ).toBe(404);
    expect((await write(3, 'withdrawn')).status).toBe(201);
    expect((await read()).status).toBe(404);
  });
  it('uses separate 30-day windows for workspace health and never imports another tenant�s receipts', async () => {
    const auth = new AuthenticationService(db),
      session = await auth.register(
        crypto.randomUUID() + '@example.invalid',
        crypto.randomUUID(),
        'Activity report'
      );
    const principal = (await auth.principal(session!.token))!,
      tenantId = [...principal.memberships.keys()][0]!;
    const insert = (id: string, days: number) =>
      db.withTenantScope({ tenantId: id, userId: principal.userId }, (c) =>
        c.query(
          "INSERT INTO usage_records(tenant_id,kind,outcome,provider,model,input_tokens,output_tokens,created_at) VALUES(app_tenant_id(),'chat','succeeded','fixture','fixture',3,4,now()-$1::integer*interval '1 day')",
          [days]
        )
      );
    for (const days of [1, 2, 40, 61]) await insert(tenantId, days);
    await insert(other, 1);
    const get = (id: string) =>
      handler(
        request('/v1/tenants/' + id + '/health-summary', {
          headers: { cookie: 'session=' + session!.token }
        })
      );
    const visit = (id: string, csrf = 'ok') =>
      handler(
        request('/v1/tenants/' + id + '/workspace-entry', {
          method: 'POST',
          headers: { cookie: 'session=' + session!.token + '; csrf=ok', 'x-csrf-token': csrf },
          body: '{}'
        })
      );
    expect((await visit(other)).status).toBe(403);
    expect((await visit(tenantId, 'bad')).status).toBe(403);
    expect((await (await get(tenantId)).json()).observations.sessions).toBe('0');
    expect((await Promise.all([visit(tenantId), visit(tenantId)])).map((r) => r.status)).toEqual([
      200, 200
    ]);
    const observed = (await (await get(tenantId)).json()).observations;
    expect(observed.sessions).toBe('1');
    expect(observed.previous).toBe('0');
    expect(observed.series).toEqual([]);
    expect(Object.keys(observed).sort()).toEqual(['last', 'previous', 'series', 'sessions']);
    await db.withTenantScope({ tenantId: other, userId: principal.userId }, async (c) =>
      expect(
        (await c.query('SELECT * FROM workspace_entries WHERE tenant_id=$1', [tenantId])).rows
      ).toHaveLength(0)
    );
    expect((await get(other)).status).toBe(403);
    expect(await (await get(tenantId)).json()).toMatchObject({
      requests: '2',
      prior_requests: '1',
      recorded_tokens: '14',
      mean_rating: null,
      open_cases: '0'
    });
    const sample = (id: string, ms: number, outcome: string, days = 0) =>
      db.withTenantScope({ tenantId: id, userId: principal.userId }, (c) =>
        c.query(
          "INSERT INTO usage_records(tenant_id,kind,outcome,provider,model,duration_ms,created_at) VALUES(app_tenant_id(),'chat',$1,'fixture','fixture',$2,now()-$3::int*interval '1 day')",
          [outcome, ms, days]
        )
      );
    await sample(tenantId, 100, 'succeeded');
    await sample(tenantId, 300, 'succeeded');
    await sample(tenantId, 5000, 'failed');
    await sample(tenantId, 700, 'succeeded', 9);
    await sample(other, 800, 'succeeded');
    expect((await (await get(tenantId)).json()).observations.series).toEqual([
      { day: expect.any(String), kind: 'chat', samples: 2, median: 200, p95: 290 }
    ]);
  });
  it('applies playground authentication, tenant scope, CSRF, bounded text and rate limits to dictated questions', async () => {
    const auth = new AuthenticationService(db),
      session = await auth.login('http-owner@example.invalid', 'HTTP secure password');
    const services = {
      auth,
      memberships: new MembershipService(db),
      limiter: new PostgresRateLimiter(db),
      mail,
      database: db,
      rag: new RagService(db)
    };
    const ip = crypto.randomUUID(),
      headers = {
        cookie: 'session=' + session!.token + '; csrf=voice',
        'x-csrf-token': 'voice',
        'x-forwarded-for': ip
      };
    const send = (id: string, question: unknown, h: HeadersInit = headers, bot = publicBot) =>
      handleApiRequest(
        request('/v1/tenants/' + id + '/chatbots/' + bot + '/playground', {
          method: 'POST',
          headers: h,
          body: JSON.stringify({ question })
        }),
        services
      );
    expect((await send(tenant, 'question', {})).status).toBe(401);
    expect((await send(other, 'question')).status).toBe(403);
    expect(
      await (await send(tenant, 'question', { ...headers, 'x-csrf-token': 'invalid' })).json()
    ).toEqual({ error: 'CSRF_INVALID' });
    expect((await send(tenant, 'question', headers, crypto.randomUUID())).status).toBe(404);
    for (const value of [null, 42, '  ', 'x'.repeat(4001)])
      expect((await send(tenant, value)).status).toBe(400);
    for (let i = 5; i < 20; i++) expect((await send(tenant, '')).status).toBe(400);
    const limited = await send(tenant, 'valid transcript');
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'RATE_LIMITED' });
  });
  it('treats malformed session cookies as unauthenticated', async () => {
    expect((await handler(request('/v1/me', { headers: { cookie: 'session=%' } }))).status).toBe(
      401
    );
  });
  it('rejects malformed public inputs and preserves separate name-only leads', async () => {
    const suffix = crypto.randomUUID();
    const send = (route: string, input: unknown) =>
      handler(
        request('/v1/public/chatbots/' + publicId + '/' + route, {
          method: 'POST',
          headers: { origin: 'https://customer.example', 'x-forwarded-for': suffix },
          body: JSON.stringify(input)
        })
      );
    expect((await send('messages', { question: 17 })).status).toBe(400);
    for (const fields of [
      { email: 17 },
      { name: {} },
      { conversationId: 'invalid', name: 'test' }
    ]) {
      expect((await send('leads', { consent: true, ...fields })).status).toBe(400);
    }
    const names = ['First ' + suffix, 'Second ' + suffix];
    try {
      const submit = (name: string) => send('leads', { name, consent: true });
      expect(
        (await Promise.all([submit(names[0]!), submit(names[0]!)])).map((r) => r.status).sort()
      ).toEqual([201, 409]);
      expect((await submit(names[1]!)).status).toBe(201);
      await db.withTenantScope({ tenantId: tenant, userId: owner }, async (c) => {
        expect(
          (await c.query('SELECT id FROM leads WHERE name=ANY($1::text[])', [names])).rows
        ).toHaveLength(2);
      });
    } finally {
      await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
        c.query('DELETE FROM leads WHERE name=ANY($1::text[])', [names])
      );
    }
  });
  it('rejects unauthorized and enforces CSRF on membership writes', async () => {
    expect(
      (await handler(request(`/v1/tenants/${tenant}/members`, { method: 'GET' }))).status
    ).toBe(401);
    const login = await handler(
      request('/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: 'http-owner@example.invalid',
          password: 'HTTP secure password'
        })
      })
    );
    expect(login.status).toBe(200);
    expect(login.headers.getSetCookie()).toHaveLength(2);
    const cookies = login.headers.get('set-cookie')!;
    const session = cookies.match(/session=([^;]+)/)![1],
      csrf = cookies.match(/csrf=([^;]+)/)![1];
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/members`, {
            method: 'POST',
            headers: {
              cookie: `session=${session}; csrf=${csrf}`,
              'content-type': 'application/json'
            },
            body: JSON.stringify({ email: 'member-http@example.invalid', role: 'client_member' })
          })
        )
      ).status
    ).toBe(403);
  });
  it('delivers the reset token only through mail and keeps the response generic', async () => {
    const payload = (email: string) =>
      handler(
        request('/v1/auth/password-reset/request', {
          method: 'POST',
          headers: { 'x-forwarded-for': crypto.randomUUID() },
          body: JSON.stringify({ email })
        })
      );
    const existing = await payload('http-owner@example.invalid');
    const absent = await payload(crypto.randomUUID() + '@example.invalid');
    expect([existing.status, absent.status]).toEqual([202, 202]);
    expect(await existing.json()).toEqual(await absent.json());
    await vi.waitFor(() => expect(mail.outbox.at(-1)?.subject).toBe('Reset your password'));
  });
  it('requires the invited active identity and preserves the global password and single use', async () => {
    const email = crypto.randomUUID() + '@example.invalid',
      password = 'Original invitation test password';
    const uid = crypto.randomUUID(),
      invite = crypto.randomUUID(),
      hash = await hashPassword(password);
    await db.query('INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)', [
      uid,
      email,
      hash
    ]);
    await db.withTenantScope({ tenantId: other, userId: owner }, (c) =>
      c.query(
        "INSERT INTO invitations(tenant_id,email,role,token_hash,expires_at,invited_by) VALUES(app_tenant_id(),$1,'client_member',$2,now()+interval '1 hour',$3)",
        [email, hashToken(invite), owner]
      )
    );
    const auth = new AuthenticationService(db),
      recipient = await auth.login(email, password),
      outsider = await auth.login('http-owner@example.invalid', 'HTTP secure password');
    const accept = (session?: string) =>
      handler(
        request('/v1/invitations/accept', {
          method: 'POST',
          headers: {
            'x-forwarded-for': crypto.randomUUID(),
            ...(session
              ? { cookie: 'session=' + session + '; csrf=proof', 'x-csrf-token': 'proof' }
              : {})
          },
          body: JSON.stringify({ token: invite, password: 'Unrelated new password' })
        })
      );
    expect((await accept()).status).toBe(400);
    expect((await accept(outsider!.token)).status).toBe(400);
    await db.query("UPDATE users SET status='suspended' WHERE id=$1", [uid]);
    expect((await accept(recipient!.token)).status).toBe(403);
    expect((await accept()).status).toBe(400);
    const saved = await db.query('SELECT status,password_hash FROM users WHERE id=$1', [uid]);
    expect(saved.rows[0]?.status).toBe('suspended');
    expect(saved.rows[0]?.password_hash === hash).toBe(true);
    await db.query("UPDATE users SET status='active' WHERE id=$1", [uid]);
    expect((await accept(recipient!.token)).status).toBe(200);
    expect((await accept(recipient!.token)).status).toBe(400);
    expect((await auth.principal(recipient!.token))?.memberships.get(other)).toBe('client_member');
    expect(await auth.login(email, password)).toBeTruthy();
  });
  it('restricts provider writes by tenant and role and requires rotation on destination changes', async () => {
    const auth = new AuthenticationService(db),
      uid = crypto.randomUUID(),
      email = uid + '@example.invalid';
    await db.query('INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)', [
      uid,
      email,
      await hashPassword('Member test password')
    ]);
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES(app_tenant_id(),$1,'client_member')",
        [uid]
      )
    );
    const member = (await auth.login(email, 'Member test password'))!.token,
      admin = (await auth.login('http-owner@example.invalid', 'HTTP secure password'))!.token;
    const call = (session: string, id: string, path: string, method: string, data: unknown) =>
      handler(
        request('/v1/tenants/' + id + '/providers' + path, {
          method,
          headers: {
            cookie: 'session=' + session + '; csrf=proof',
            'x-csrf-token': 'proof',
            'x-forwarded-for': crypto.randomUUID()
          },
          body: JSON.stringify(data)
        })
      );
    const a = 'https://primary.example/v1',
      b = 'https://secondary.example/v1';
    vi.stubEnv('PROVIDER_ALLOWED_BASE_URLS', [a, b].join(','));
    try {
      const config = {
        kind: 'chat',
        provider: 'openai-compatible',
        model: 'fixture',
        secret: crypto.randomUUID(),
        baseUrl: a
      };
      expect((await call(admin, other, '', 'POST', config)).status).toBe(403);
      expect((await call(member, tenant, '', 'POST', config)).status).toBe(403);
      expect((await call(member, tenant, '/test', 'POST', config)).status).toBe(403);
      const created = await call(admin, tenant, '', 'POST', config);
      expect(created.status).toBe(201);
      const id = (await created.json()).id,
        path = '/' + id;
      const stored = () =>
        db.withTenantScope(
          { tenantId: tenant, userId: owner },
          async (c) =>
            (
              await c.query(
                'SELECT encrypted_secret,configuration FROM provider_credentials WHERE id=$1',
                [id]
              )
            ).rows[0]!
        );
      const original = await stored();
      expect((await call(member, tenant, path, 'PATCH', { model: 'x', baseUrl: b })).status).toBe(
        403
      );
      expect((await call(member, tenant, path, 'DELETE', {})).status).toBe(403);
      expect((await call(admin, tenant, path, 'PATCH', { model: 'x', baseUrl: b })).status).toBe(
        422
      );
      expect((await stored()).encrypted_secret.equals(original.encrypted_secret)).toBe(true);
      expect((await stored()).configuration.baseUrl).toBe(a);
      expect(
        (
          await call(admin, tenant, path, 'PATCH', {
            model: 'x',
            baseUrl: b,
            secret: crypto.randomUUID()
          })
        ).status
      ).toBe(200);
      expect((await stored()).configuration.baseUrl).toBe(b);
      expect((await stored()).encrypted_secret.equals(original.encrypted_secret)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('withdraws public configuration, messages, leads and preflight immediately on suspension', async () => {
    const id = crypto.randomUUID(),
      pub = crypto.randomUUID();
    await db.query('INSERT INTO tenants(id,name,slug) VALUES($1::uuid,$2,$1::uuid::text)', [
      id,
      'Widget security test'
    ]);
    await db.withTenantScope({ tenantId: id, userId: owner }, (c) =>
      c.query(
        "INSERT INTO chatbots(tenant_id,public_id,name,is_active,allowed_domains) VALUES(app_tenant_id(),$1,'Suspension test',true,$2)",
        [pub, JSON.stringify(['https://customer.example'])]
      )
    );
    const call = (path: string, method: string) =>
      handler(
        request('/v1/public/chatbots/' + pub + path, {
          method,
          headers: { origin: 'https://customer.example' }
        })
      );
    expect((await call('', 'GET')).status).toBe(200);
    await db.query("UPDATE tenants SET status='suspended' WHERE id=$1", [id]);
    for (const [path, method] of [
      ['', 'GET'],
      ['/messages', 'POST'],
      ['/leads', 'POST'],
      ['/startup', 'POST']
    ] as const)
      expect((await call(path, method)).status).toBe(404);
    expect((await call('/messages', 'OPTIONS')).status).toBe(403);
  });
  it('allows widget CORS only for an allowed origin', async () => {
    const allowed = await handler(
      request(`/v1/public/chatbots/${publicId}`, {
        headers: { origin: 'https://customer.example' }
      })
    );
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://customer.example');
    expect((await allowed.json()).publicId).toBe(publicId);
    for (const path of ['messages', 'leads', 'startup']) {
      const preflight = await handler(
        request(`/v1/public/chatbots/${publicId}/${path}`, {
          method: 'OPTIONS',
          headers: { origin: 'https://customer.example' }
        })
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-methods')).toBe('GET,POST');
    }
    expect(
      (
        await handler(
          request(`/v1/public/chatbots/${publicId}`, {
            headers: { origin: 'https://attacker.example' }
          })
        )
      ).status
    ).toBe(403);
  });
  it('persists only valid exact widget origins through the tenant-scoped bot API', async () => {
    const login = await handler(
      request('/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'http-owner@example.invalid',
          password: 'HTTP secure password'
        })
      })
    );
    const cookies = login.headers.get('set-cookie')!;
    const session = cookies.match(/session=([^;]+)/)![1];
    const csrf = cookies.match(/csrf=([^;]+)/)![1]!;
    const updated = await handler(
      request(`/v1/tenants/${tenant}/chatbots/${publicBot}`, {
        method: 'PATCH',
        headers: {
          cookie: `session=${session}; csrf=${csrf}`,
          'x-csrf-token': csrf,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          allowedDomains: ['https://customer.example', 'http://localhost:3000']
        })
      })
    );
    expect(updated.status).toBe(200);
    expect((await updated.json()).allowed_domains).toEqual([
      'https://customer.example',
      'http://localhost:3000'
    ]);
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/chatbots/${publicBot}`, {
            method: 'PATCH',
            headers: {
              cookie: `session=${session}; csrf=${csrf}`,
              'x-csrf-token': csrf,
              'content-type': 'application/json'
            },
            body: JSON.stringify({ allowedDomains: ['customer.example'] })
          })
        )
      ).status
    ).toBe(400);
  });
  it('lists only tenant-scoped persisted conversations and their messages', async () => {
    const conversation = await db.withTenantScope(
      { tenantId: tenant, userId: owner },
      async (c) => {
        const created = await c.query<{ id: string }>(
          'INSERT INTO conversations (tenant_id,chatbot_id) VALUES (app_tenant_id(),$1) RETURNING id',
          [publicBot]
        );
        await c.query(
          "INSERT INTO messages (tenant_id,conversation_id,role,content) VALUES (app_tenant_id(),$1,'user','tenant-only conversation')",
          [created.rows[0]!.id]
        );
        return created.rows[0]!.id;
      }
    );
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const cookie = `session=${session!.token}`;
    const listed = await handler(
      request(`/v1/tenants/${tenant}/conversations?q=tenant-only`, { headers: { cookie } })
    );
    expect(listed.status).toBe(200);
    expect((await listed.json())[0].id).toBe(conversation);
    const detail = await handler(
      request(`/v1/tenants/${tenant}/conversations/${conversation}`, { headers: { cookie } })
    );
    expect(detail.status).toBe(200);
    expect((await detail.json()).messages[0].content).toBe('tenant-only conversation');
    expect(
      (await handler(request(`/v1/tenants/${other}/conversations`, { headers: { cookie } }))).status
    ).toBe(403);
  });
  it('creates and consumes one-time invitations and blocks cross-tenant requests', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const csrf = 'testcsrf';
    const cookie = `session=${session!.token}; csrf=${csrf}`;
    expect(
      (
        await handler(
          request(`/v1/tenants/${other}/invitations`, {
            method: 'POST',
            headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
            body: JSON.stringify({ email: 'cross@example.invalid', role: 'client_member' })
          })
        )
      ).status
    ).toBe(403);
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/invitations`, {
            method: 'POST',
            headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
            body: JSON.stringify({
              email: crypto.randomUUID() + '@example.invalid',
              role: 'client_member'
            })
          })
        )
      ).status
    ).toBe(201);
    const token = mail.outbox.at(-1)!.text.match(/#token=([\w-]+)/)![1]!;
    expect(
      (
        await handler(
          request('/v1/invitations/accept', {
            method: 'POST',
            body: JSON.stringify({ token, password: 'Invitation secure password' })
          })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await handler(
          request('/v1/invitations/accept', {
            method: 'POST',
            body: JSON.stringify({ token, password: 'Invitation secure password' })
          })
        )
      ).status
    ).toBe(400);
  });

  it('scores confirmed lead criteria using only the current owner policy without changing status', async () => {
    const auth = new AuthenticationService(db),
      session = (await auth.register(
        crypto.randomUUID() + '@example.invalid',
        crypto.randomUUID(),
        'Scoring'
      ))!;
    const who = (await auth.principal(session.token))!,
      tenantId = [...who.memberships.keys()][0]!,
      scope = { tenantId, userId: who.userId };
    const id = await db.withTenantScope(scope, async (c) => {
      const r = await c.query(
        "INSERT INTO leads(tenant_id,name,consented_at,created_at) SELECT app_tenant_id(),'Prospect '||g,now(),now()-g*interval '1 second' FROM generate_series(105,105) g RETURNING id,name"
      );
      return r.rows.find((l) => l.name === 'Prospect 105')!.id;
    });
    const call = (suffix: string, input?: unknown, target = tenantId, csrf = 'yes') =>
      handler(
        request('/v1/tenants/' + target + '/leads' + suffix, {
          headers: { cookie: 'session=' + session.token + '; csrf=yes', 'x-csrf-token': csrf },
          ...(input ? { method: 'PATCH', body: JSON.stringify(input) } : {})
        })
      );

    const get = async () => (await (await call('?page=1')).json()).items[0];
    expect((await get()).score).toBeNull();
    const weights = { need: 45, budget: 30, authority: 15, timing: 10, revision: 0 };
    expect((await call('/scoring', weights, other)).status).toBe(403);
    expect((await call('/scoring', weights, tenantId, 'bad')).status).toBe(403);
    expect((await call('/scoring', { ...weights, need: 44 })).status).toBe(400);
    expect((await call('/scoring', weights)).status).toBe(200);
    expect((await call('/scoring', weights)).status).toBe(409);
    expect((await call('/' + id, { status: 'new', revision: 0, criteria: ['fake'] })).status).toBe(
      400
    );
    expect(
      (await call('/' + id, { status: 'new', revision: 0, criteria: ['budget', 'budget'] })).status
    ).toBe(400);
    expect(
      (await call('/' + id, { status: 'new', revision: 0, criteria: ['budget', 'need'] })).status
    ).toBe(200);
    expect(await get()).toMatchObject({ status: 'new', score: 75 });
    expect((await call('/scoring', { ...weights, revision: 1, need: 25, timing: 30 })).status).toBe(
      200
    );
    expect(await get()).toMatchObject({ status: 'new', score: 55 });
    await db.withTenantScope(scope, async (c) => {
      expect(
        (
          await c.query(
            "SELECT id FROM audit_logs WHERE tenant_id=app_tenant_id() AND action='lead.scoring_changed'"
          )
        ).rows
      ).toHaveLength(2);
      await c.query(
        "UPDATE tenant_memberships SET role='client_member' WHERE tenant_id=app_tenant_id() AND user_id=app_user_id()"
      );
    });
    expect((await call('/scoring', { ...weights, revision: 2 })).status).toBe(403);
  });
  it('segments the entire CRM, serializes lead edits and shields private history across tenants', async () => {
    const auth = new AuthenticationService(db),
      session = (await auth.register(
        crypto.randomUUID() + '@example.invalid',
        crypto.randomUUID(),
        'CRM test'
      ))!;
    const who = (await auth.principal(session.token))!,
      tenantId = [...who.memberships.keys()][0]!,
      scope = { tenantId, userId: who.userId };
    const id = await db.withTenantScope(scope, async (c) => {
      const r = await c.query(
        "INSERT INTO leads(tenant_id,name,consented_at,created_at) SELECT app_tenant_id(),'Prospect '||g,now(),now()-g*interval '1 second' FROM generate_series(1,105) g RETURNING id,name"
      );
      return r.rows.find((l) => l.name === 'Prospect 105')!.id;
    });
    const call = (suffix: string, input?: unknown, target = tenantId, csrf = 'yes') =>
      handler(
        request('/v1/tenants/' + target + '/leads' + suffix, {
          headers: { cookie: 'session=' + session.token + '; csrf=yes', 'x-csrf-token': csrf },
          ...(input ? { method: 'PATCH', body: JSON.stringify(input) } : {})
        })
      );
    expect(await (await call('')).json()).toHaveLength(100);
    expect((await (await call('?page=6')).json()).items).toHaveLength(5);
    expect((await call('?page=0')).status).toBe(400);
    expect((await call('?page=1&status=unknown')).status).toBe(400);
    expect((await (await call('?page=1&q=105')).json()).items[0]).toMatchObject({
      id,
      revision: 0
    });
    const payload = {
      revision: 0,
      status: 'qualified',
      notes: 'private fixture notes',
      followUp: '2020-01-01'
    };
    const path = '/' + id;
    expect((await call(path, payload, other)).status).toBe(403);
    expect((await call(path, payload, tenantId, 'wrong')).status).toBe(403);
    expect((await call(path, { ...payload, notes: 42 })).status).toBe(400);
    expect((await call(path, { ...payload, followUp: '2026-02-30' })).status).toBe(400);
    expect(
      (
        await Promise.all([
          call(path, payload),
          call(path, { ...payload, notes: 'conflicting notes' })
        ])
      )
        .map((r) => r.status)
        .sort()
    ).toEqual([200, 409]);
    const rows = await (await call('?page=1&status=qualified&follow=due')).json();
    expect(rows.items).toHaveLength(1);
    expect(rows.items[0]).toMatchObject({ id, revision: 1, follow_up: '2020-01-01' });
    expect(rows.items[0].history).toHaveLength(1);
    expect((await call(path, { status: 'closed', revision: 1 })).status).toBe(200);
    expect((await (await call('?page=1&follow=due')).json()).items).toHaveLength(0);
    const history = (await (await call('?page=1&status=closed')).json()).items[0].history;
    expect(history.map((h: { status: string }) => h.status)).toEqual(['closed', 'qualified']);
    expect(JSON.stringify(history)).not.toContain('notes');
    await db.withTenantScope(scope, async (c) => {
      const logs = await c.query(
        "SELECT metadata FROM audit_logs WHERE tenant_id=app_tenant_id() AND target_id=$1 AND action='lead.updated'",
        [id]
      );
      expect(logs.rows).toHaveLength(2);
      expect(JSON.stringify(logs.rows)).not.toContain('notes');
    });
  });
  it('requires explicit lead consent and isolates the resulting tenant lead', async () => {
    const email = crypto.randomUUID() + '@example.invalid';
    const submit = (consent: unknown) =>
      handler(
        request('/v1/public/chatbots/' + publicId + '/leads', {
          method: 'POST',
          headers: { origin: 'https://customer.example', 'x-forwarded-for': email },
          body: JSON.stringify({ email, consent })
        })
      );
    for (const consent of [undefined, false, 'false'])
      expect((await submit(consent)).status).toBe(400);
    expect((await submit(true)).status).toBe(201);
    expect((await submit(true)).status).toBe(409);
    const rows = (tenantId: string) =>
      db.withTenantScope({ tenantId, userId: owner }, (c) =>
        c.query('SELECT chatbot_id,consented_at FROM leads WHERE email=$1', [email])
      );
    expect((await rows(tenant)).rows).toEqual([
      { chatbot_id: publicBot, consented_at: expect.any(Date) }
    ]);
    expect((await rows(other)).rows).toHaveLength(0);
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query('DELETE FROM leads WHERE email=$1', [email])
    );
  });
  it('creates, assigns and resolves a handoff within its workspace', async () => {
    const conversation = await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        'INSERT INTO conversations(tenant_id,chatbot_id) VALUES(app_tenant_id(),$1) RETURNING id',
        [publicBot]
      )
    );
    const conversationId = conversation.rows[0]!.id;
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const headers = {
      cookie: 'session=' + session!.token + '; csrf=handoff',
      'x-csrf-token': 'handoff',
      'x-forwarded-for': conversationId
    };
    const path = '/v1/tenants/' + tenant + '/handoffs';
    const created = await handler(
      request(path, { method: 'POST', headers, body: JSON.stringify({ conversationId }) })
    );
    expect(created.status).toBe(201);
    const id = (await created.json()).id;
    const change = (assignedTo: string, status: string) =>
      handler(
        request(path + '/' + id, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ assignedTo, status, notes: 'Fixture note' })
        })
      );
    expect((await change(crypto.randomUUID(), 'assigned')).status).toBe(404);
    expect(await (await change(owner, 'assigned')).json()).toMatchObject({
      assigned_to: owner,
      status: 'assigned'
    });
    expect(await (await change(owner, 'resolved')).json()).toMatchObject({
      status: 'resolved',
      resolved_at: expect.any(String),
      internal_notes: 'Fixture note'
    });
    expect((await handler(request('/v1/tenants/' + other + '/handoffs', { headers }))).status).toBe(
      403
    );
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query('DELETE FROM conversations WHERE id=$1', [conversationId])
    );
  });
  it('manages consented workspace and personal memories only within the authenticated workspace', async () => {
    const session = await new AuthenticationService(db).login(
      'http-owner@example.invalid',
      'HTTP secure password'
    );
    const csrf = 'memory-csrf';
    const headers = {
      cookie: `session=${session!.token}; csrf=${csrf}`,
      'x-csrf-token': csrf,
      'content-type': 'application/json'
    };
    const path = `/v1/tenants/${tenant}/memories`;
    const expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
    const create = (scope: string, consent: unknown = true) =>
      handler(
        request(path, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            scope,
            title: 'Renewal date',
            content: 'The renewal is 17 May.',
            expiresAt,
            consent
          })
        })
      );
    expect((await create('workspace', false)).status).toBe(400);
    const workspaceCreated = await create('workspace');
    expect(workspaceCreated.status).toBe(201);
    const workspaceMemory = await workspaceCreated.json();
    const workspaceUpdate = await handler(
      request(`${path}/${workspaceMemory.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          scope: 'workspace',
          title: 'Renewal date',
          content: 'The updated renewal is 17 May.',
          expiresAt,
          consent: true
        })
      })
    );
    expect(workspaceUpdate.status).toBe(200);
    expect((await create('user')).status).toBe(201);
    const memberId = crypto.randomUUID();
    await db.query("INSERT INTO users(id,email,password_hash,status) VALUES($1,$2,$3,'active')", [
      memberId,
      `${memberId}@example.invalid`,
      await hashPassword('Memory member secure password')
    ]);
    await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role,status) VALUES(app_tenant_id(),$1,'client_member','active')",
        [memberId]
      )
    );
    const memberSession = await new AuthenticationService(db).login(
      `${memberId}@example.invalid`,
      'Memory member secure password'
    );
    const memberHeaders = {
      cookie: `session=${memberSession!.token}; csrf=${csrf}`,
      'x-csrf-token': csrf,
      'content-type': 'application/json'
    };
    expect(await handler(request(path, { headers: memberHeaders })).then((r) => r.json())).toEqual(
      []
    );
    expect(
      (
        await handler(
          request(path, {
            method: 'POST',
            headers: memberHeaders,
            body: JSON.stringify({
              scope: 'workspace',
              title: 'Unauthorized shared memory',
              content: 'This should not be shared.',
              expiresAt,
              consent: true
            })
          })
        )
      ).status
    ).toBe(403);
    const memberMemory = await handler(
      request(path, {
        method: 'POST',
        headers: memberHeaders,
        body: JSON.stringify({
          scope: 'user',
          title: 'Personal work context',
          content: 'My project uses a reviewed release process.',
          expiresAt,
          consent: true
        })
      })
    );
    expect(memberMemory.status).toBe(201);
    const memberMemoryId = (await memberMemory.json()).id as string;
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/chatbots/${publicBot}`, {
            method: 'PATCH',
            headers: memberHeaders,
            body: JSON.stringify({ workspaceMemoryEnabled: true })
          })
        )
      ).status
    ).toBe(403);
    expect(
      (
        await handler(
          request(`${path}/${memberMemoryId}`, { method: 'DELETE', headers: memberHeaders })
        )
      ).status
    ).toBe(200);
    await db.query('DELETE FROM users WHERE id=$1', [memberId]);
    const listed = await handler(request(path, { headers }));
    const memories = await listed.json();
    expect(memories).toHaveLength(2);
    expect(memories.map((memory: { scope: string }) => memory.scope).sort()).toEqual([
      'user',
      'workspace'
    ]);
    expect(memories[0].consented_at).toBeTruthy();
    const searched = await handler(
      request(`${path}?q=renewal%20date&limit=1&offset=0`, { headers })
    );
    expect(searched.status).toBe(200);
    expect(await searched.json()).toHaveLength(1);
    const nextPage = await handler(
      request(`${path}?q=renewal%20date&limit=1&offset=1`, { headers })
    );
    expect(await nextPage.json()).toHaveLength(1);
    expect(
      await handler(request(`${path}?limit=101`, { headers })).then((response) => response.status)
    ).toBe(400);
    expect((await handler(request(`/v1/tenants/${other}/memories`, { headers }))).status).toBe(403);
    const settings = await handler(
      request(`/v1/tenants/${tenant}/chatbots/${publicBot}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ workspaceMemoryEnabled: true })
      })
    );
    expect(await settings.json()).toMatchObject({ workspace_memory_enabled: true });
    const ids = memories.map((memory: { id: string }) => memory.id);
    for (const id of ids)
      expect((await handler(request(`${path}/${id}`, { method: 'DELETE', headers }))).status).toBe(
        200
      );
    await handler(
      request(`/v1/tenants/${tenant}/chatbots/${publicBot}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ workspaceMemoryEnabled: false })
      })
    );
  });
  it('rate limits repeated login attempts', async () => {
    let status = 0;
    for (let i = 0; i < 11; i++)
      status = (
        await handler(
          request('/v1/auth/login', {
            method: 'POST',
            headers: { 'x-forwarded-for': 'rate-test' },
            body: JSON.stringify({ email: 'none@example.invalid', password: 'x' })
          })
        )
      ).status;
    expect(status).toBe(429);
  });
  it('updates, suspends, removes members; logout invalidates sessions; and only allows trusted CORS', async () => {
    const login = await handler(
      request('/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: 'http-owner@example.invalid',
          password: 'HTTP secure password'
        }),
        headers: { origin: 'https://trusted.example.test' }
      })
    );
    expect(login.headers.get('set-cookie')).toContain('HttpOnly; Secure; SameSite=Lax');
    expect(login.headers.get('access-control-allow-origin')).toBe('https://trusted.example.test');
    const cookies = login.headers.get('set-cookie')!,
      session = cookies.match(/session=([^;]+)/)![1],
      csrf = cookies.match(/csrf=([^;]+)/)![1]!,
      headers = {
        cookie: `session=${session}; csrf=${csrf}`,
        'x-csrf-token': csrf,
        'content-type': 'application/json'
      };
    await handler(
      request(`/v1/tenants/${tenant}/members`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email: 'manage-http@example.invalid', role: 'client_member' })
      })
    );
    const row = await db.withTenantScope({ tenantId: tenant, userId: owner }, (c) =>
      c.query<{ user_id: string }>(
        "SELECT m.user_id FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE u.email='manage-http@example.invalid'"
      )
    );
    const id = row.rows[0]!.user_id;
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/members/${id}`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ role: 'client_owner' })
          })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/members/${id}`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ suspended: true })
          })
        )
      ).status
    ).toBe(200);
    expect(
      (await handler(request(`/v1/tenants/${tenant}/members/${id}`, { method: 'DELETE', headers })))
        .status
    ).toBe(204);
    expect((await handler(request('/v1/auth/logout', { method: 'POST', headers }))).status).toBe(
      204
    );
    expect(
      (
        await handler(
          request(`/v1/tenants/${tenant}/members`, { headers: { cookie: `session=${session}` } })
        )
      ).status
    ).toBe(401);
    expect(
      (
        await handler(
          request('/v1/auth/login', {
            method: 'POST',
            headers: { origin: 'https://evil.example' },
            body: JSON.stringify({
              email: 'http-owner@example.invalid',
              password: 'HTTP secure password'
            })
          })
        )
      ).headers.get('access-control-allow-origin')
    ).toBeNull();
  });
});
