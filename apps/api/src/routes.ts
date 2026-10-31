import { hashPassword } from '@rag/security';
import { AuthenticationService, cookieValue } from './auth.js';
import { MembershipService, type MailAdapter } from './memberships.js';
import { createCsrfToken, validCsrf, type PostgresRateLimiter } from './security.js';
import type { ApiConfig } from './config.js';
import type { Database } from '@rag/database';
import { LocalPrivateStorage } from './local-storage.js';
import { validateDocument } from '@rag/rag';
import { encryptCredential } from '@rag/security';
import type { DocumentWorker } from './document-worker.js';
import type { RagService } from './rag-service.js';

type Services = {
  auth: AuthenticationService;
  memberships: MembershipService;
  limiter: PostgresRateLimiter;
  mail: MailAdapter;
  config?: Pick<ApiConfig, 'NODE_ENV' | 'APP_BASE_URL'>;
  database: Database;
  storage?: LocalPrivateStorage;
  documentWorker?: DocumentWorker;
  rag?: RagService;
};
const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
const readCookie = (r: Request, n: string) =>
  r.headers.get('cookie')?.match(new RegExp(`(?:^|;\\s*)${n}=([^;]+)`))?.[1] ?? null;
const csrf = (r: Request) => validCsrf(readCookie(r, 'csrf'), r.headers.get('x-csrf-token'));

export async function handleApiRequest(r: Request, s: Services): Promise<Response> {
  const url = new URL(r.url);
  const body = r.method === 'GET' ? {} : await r.json().catch(() => null);
  const limited = (name: string, max: number) =>
    s.limiter
      .allow(`${name}:${r.headers.get('x-forwarded-for') ?? 'local'}`, max)
      .then((ok) => !ok);
  const cors = () => {
    const origin = r.headers.get('origin');
    return origin && origin === s.config?.APP_BASE_URL
      ? {
          'access-control-allow-origin': origin,
          'access-control-allow-credentials': 'true',
          vary: 'Origin'
        }
      : {};
  };
  if (r.method === 'POST' && url.pathname === '/v1/auth/login' && body) {
    if (await limited('login', 10)) return json({ error: 'RATE_LIMITED' }, 429);
    const v = body as { email?: string; password?: string };
    const session = await s.auth.login(v.email ?? '', v.password ?? '');
    if (!session) return json({ error: 'INVALID_CREDENTIALS' }, 401);
    const c = createCsrfToken();
    const secure = s.config?.NODE_ENV === 'production' ? '; Secure' : '';
    return json({ ok: true }, 200, {
      ...cors(),
      'set-cookie': `session=${encodeURIComponent(session.token)}; HttpOnly${secure}; SameSite=Lax; Path=/, csrf=${c}${secure}; SameSite=Lax; Path=/`
    });
  }
  if (r.method === 'OPTIONS')
    return new Response(null, {
      status: 204,
      headers: {
        ...cors(),
        'access-control-allow-methods': 'GET,POST,PATCH,DELETE',
        'access-control-allow-headers': 'content-type,x-csrf-token'
      }
    });
  if (r.method === 'POST' && url.pathname === '/v1/auth/password-reset/request' && body) {
    if (await limited('reset', 5)) return json({ error: 'RATE_LIMITED' }, 429);
    await s.auth.requestPasswordReset((body as { email?: string }).email ?? '');
    return json({ ok: true }, 202);
  }
  if (r.method === 'POST' && url.pathname === '/v1/auth/password-reset/confirm' && body) {
    if (await limited('reset-confirm', 5)) return json({ error: 'RATE_LIMITED' }, 429);
    const v = body as { token?: string; password?: string };
    return v.token &&
      v.password &&
      (await s.auth.resetPassword(v.token, await hashPassword(v.password)))
      ? json({ ok: true })
      : json({ error: 'INVALID_RESET_TOKEN' }, 400);
  }
  if (r.method === 'POST' && url.pathname === '/v1/invitations/accept' && body) {
    if (await limited('invite-accept', 5)) return json({ error: 'RATE_LIMITED' }, 429);
    const v = body as { token?: string; password?: string };
    return v.token && v.password && (await s.memberships.acceptInvitation(v.token, v.password))
      ? json({ ok: true })
      : json({ error: 'INVALID_INVITATION' }, 400);
  }
  const token = cookieValue(r.headers.get('cookie') ?? undefined);
  const principal = token ? await s.auth.principal(token) : null;
  const providers = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/providers$/);
  if (providers) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = providers[1]!;
    if (!principal.isSuperAdmin && !principal.memberships.has(tenantId))
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method === 'GET')
      return json(
        await s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
          c
            .query(
              'SELECT id,kind,provider,model,configuration,validated_at,created_at FROM provider_credentials WHERE tenant_id=app_tenant_id() AND replaced_at IS NULL ORDER BY created_at DESC'
            )
            .then((x) => x.rows)
        )
      );
    if (r.method === 'POST') {
      if (!csrf(r) || (await limited('provider', 10))) return json({ error: 'CSRF_INVALID' }, 403);
      const v = body as {
        kind?: 'chat' | 'embedding';
        provider?: string;
        model?: string;
        secret?: string;
        baseUrl?: string;
      };
      if (!v.kind || !v.provider || !v.model || !v.secret)
        return json({ error: 'INVALID_INPUT' }, 400);
      const secret = v.secret;
      if (!['openai', 'gemini', 'nvidia', 'openai-compatible'].includes(v.provider))
        return json({ error: 'UNSUPPORTED_PROVIDER' }, 400);
      try {
        const result = await s.database.withTenantScope(
          { tenantId, userId: principal.userId },
          (c) =>
            c.query(
              'INSERT INTO provider_credentials (tenant_id,kind,provider,model,encrypted_secret,encryption_key_id,configuration,validated_at) VALUES (app_tenant_id(),$1,$2,$3,$4,$5,$6,now()) RETURNING id,kind,provider,model,configuration,validated_at',
              [
                v.kind,
                v.provider,
                v.model,
                encryptCredential(secret),
                'aes-256-gcm-v1',
                { baseUrl: v.baseUrl ?? null }
              ]
            )
        );
        return json(result.rows[0], 201);
      } catch {
        return json({ error: 'PROVIDER_CONFIGURATION_FAILED' }, 422);
      }
    }
  }
  const chat = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/chatbots\/([^/]+)\/playground$/);
  if (chat && r.method === 'POST') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = chat[1]!,
      botId = chat[2]!;
    if (!principal.isSuperAdmin && !principal.memberships.has(tenantId))
      return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r) || (await limited('playground', 20))) return json({ error: 'CSRF_INVALID' }, 403);
    const v = body as { question?: string };
    if (!v.question?.trim() || !s.rag) return json({ error: 'INVALID_INPUT' }, 400);
    try {
      return json(
        await s.rag.answer({
          tenantId,
          userId: principal.userId,
          chatbotId: botId,
          question: v.question.trim()
        })
      );
    } catch {
      return json({ error: 'RAG_UNAVAILABLE' }, 422);
    }
  }
  if (r.method === 'GET' && url.pathname === '/v1/me') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    return json({
      userId: principal.userId,
      isSuperAdmin: principal.isSuperAdmin,
      memberships: [...principal.memberships].map(([tenantId, role]) => ({ tenantId, role }))
    });
  }
  if (r.method === 'GET' && url.pathname === '/v1/admin/overview') {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    const [tenants, users] = await Promise.all([
      s.database.query<{ count: string }>('SELECT count(*)::text AS count FROM tenants'),
      s.database.query<{ count: string }>('SELECT count(*)::text AS count FROM users')
    ]);
    return json({
      tenantCount: Number(tenants.rows[0]?.count ?? 0),
      userCount: Number(users.rows[0]?.count ?? 0)
    });
  }
  if (r.method === 'GET' && url.pathname === '/v1/admin/tenants') {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    const tenants = await s.database.query(
      'SELECT id, name, slug, status, created_at FROM tenants ORDER BY created_at DESC'
    );
    return json(tenants.rows);
  }
  const tenantDetail = url.pathname.match(/^\/v1\/admin\/tenants\/([^/]+)$/);
  if (r.method === 'GET' && tenantDetail?.[1]) {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    const tenant = await s.database.query<{
      id: string;
      name: string;
      slug: string;
      status: string;
    }>('SELECT id, name, slug, status FROM tenants WHERE id = $1', [tenantDetail[1]]);
    if (!tenant.rows[0]) return json({ error: 'NOT_FOUND' }, 404);
    const members = await s.database.withTenantScope(
      { tenantId: tenantDetail[1], userId: principal.userId },
      (c) =>
        c.query<{ user_id: string; email: string; role: string; status: string }>(
          'SELECT m.user_id, u.email, m.role, m.status FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=app_tenant_id() ORDER BY u.email'
        )
    );
    return json({ ...tenant.rows[0], members: members.rows });
  }
  const workspace = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/workspace$/);
  if (r.method === 'GET' && workspace?.[1]) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    if (!principal.isSuperAdmin && !principal.memberships.has(workspace[1]))
      return json({ error: 'FORBIDDEN' }, 403);
    const value = await s.database.withTenantScope(
      { tenantId: workspace[1], userId: principal.userId },
      async (c) => {
        const [bots, documents, members] = await Promise.all([
          c.query<{ count: string }>('SELECT count(*)::text AS count FROM chatbots'),
          c.query<{ count: string }>(
            'SELECT count(*)::text AS count FROM documents WHERE deleted_at IS NULL'
          ),
          c.query<{ count: string }>('SELECT count(*)::text AS count FROM tenant_memberships')
        ]);
        return {
          chatbotCount: Number(bots.rows[0]?.count ?? 0),
          documentCount: Number(documents.rows[0]?.count ?? 0),
          memberCount: Number(members.rows[0]?.count ?? 0)
        };
      }
    );
    return json(value);
  }
  if (r.method === 'POST' && url.pathname === '/v1/auth/logout') {
    if (!principal || !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    await s.auth.logout(token!);
    return json({ ok: true }, 204, {
      'set-cookie': 'session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0'
    });
  }
  const col = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/members$/),
    item = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/members\/([^/]+)$/),
    invite = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/invitations$/);
  const documents = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/documents$/);
  const processDocument = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/documents\/([^/]+)\/process$/
  );
  if (processDocument && r.method === 'POST') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = processDocument[1]!;
    if (!principal.isSuperAdmin && !principal.memberships.has(tenantId))
      return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r) || (await limited('process', 10))) return json({ error: 'CSRF_INVALID' }, 403);
    if (!s.documentWorker) return json({ error: 'WORKER_UNCONFIGURED' }, 503);
    try {
      return json(await s.documentWorker.process(tenantId, principal.userId, processDocument[2]!));
    } catch {
      return json({ error: 'PROCESSING_FAILED' }, 422);
    }
  }
  if (documents) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = documents[1]!;
    if (!principal.isSuperAdmin && !principal.memberships.has(tenantId))
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method === 'GET')
      return json(
        await s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
          c
            .query(
              'SELECT id, filename, mime_type, byte_size, status, progress, error_message, created_at FROM documents WHERE deleted_at IS NULL ORDER BY created_at DESC'
            )
            .then((x) => x.rows)
        )
      );
    if (r.method === 'POST') {
      if (!csrf(r) || (await limited('upload', 10))) return json({ error: 'CSRF_INVALID' }, 403);
      if (!s.storage) return json({ error: 'STORAGE_UNCONFIGURED' }, 503);
      try {
        const form = await r.formData();
        const file = form.get('file');
        if (!(file instanceof File)) return json({ error: 'INVALID_UPLOAD' }, 400);
        validateDocument({ name: file.name, contentType: file.type, size: file.size });
        const created: { rows: { id: string }[] } = await s.database.withTenantScope(
          { tenantId, userId: principal.userId },
          (c) =>
            c.query<{ id: string }>(
              "INSERT INTO documents (tenant_id,storage_key,filename,mime_type,byte_size,status,progress) VALUES (app_tenant_id(),$1,$2,$3,$4,'queued',0) RETURNING id",
              ['pending', file.name, file.type, file.size]
            )
        );
        const id = created.rows[0]!.id;
        const stored = await s.storage.put({
          tenantId,
          documentId: id,
          contentType: file.type,
          bytes: new Uint8Array(await file.arrayBuffer())
        });
        await s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
          c.query(
            "UPDATE documents SET storage_key=$1,status='extracting',progress=10 WHERE id=$2 AND tenant_id=app_tenant_id()",
            [stored.key, id]
          )
        );
        return json({ id, status: 'extracting' }, 201);
      } catch {
        return json({ error: 'INVALID_UPLOAD' }, 400);
      }
    }
  }
  const bots = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/chatbots$/),
    bot = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/chatbots\/([^/]+)$/);
  if (bots || bot) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = bots?.[1] ?? bot?.[1];
    if (!tenantId || (!principal.isSuperAdmin && !principal.memberships.has(tenantId)))
      return json({ error: 'FORBIDDEN' }, 403);
    try {
      const access = { tenantId, userId: principal.userId };
      if (r.method === 'GET' && bots)
        return json(
          await s.database.withTenantScope(access, (c) =>
            c
              .query(
                'SELECT id, public_id, name, welcome_message, language, instructions, response_style, branding, is_active, created_at FROM chatbots ORDER BY created_at DESC'
              )
              .then((x) => x.rows)
          )
        );
      if (r.method !== 'GET' && (!csrf(r) || (await limited('chatbot', 30))))
        return json({ error: 'CSRF_INVALID' }, 403);
      if (r.method === 'POST' && bots && body) {
        const v = body as {
          name?: string;
          welcomeMessage?: string;
          language?: string;
          instructions?: string;
          responseStyle?: string;
          branding?: unknown;
        };
        const name = v.name?.trim();
        if (!name) return json({ error: 'INVALID_INPUT' }, 400);
        const result = await s.database.withTenantScope(access, (c) =>
          c.query(
            'INSERT INTO chatbots (tenant_id,name,welcome_message,language,instructions,response_style,branding) VALUES (app_tenant_id(),$1,$2,$3,$4,$5,$6) RETURNING id, public_id, name, is_active',
            [
              name,
              v.welcomeMessage?.trim() || 'How can I help you today?',
              v.language?.trim() || 'en',
              v.instructions?.trim() || '',
              v.responseStyle?.trim() || 'professional',
              v.branding ?? {}
            ]
          )
        );
        return json(result.rows[0], 201);
      }
      if (r.method === 'PATCH' && bot && body) {
        const v = body as {
          name?: string;
          welcomeMessage?: string;
          language?: string;
          instructions?: string;
          responseStyle?: string;
          branding?: unknown;
          isActive?: boolean;
        };
        const updated = await s.database.withTenantScope(access, (c) =>
          c.query(
            'UPDATE chatbots SET name=COALESCE($1,name),welcome_message=COALESCE($2,welcome_message),language=COALESCE($3,language),instructions=COALESCE($4,instructions),response_style=COALESCE($5,response_style),branding=COALESCE($6,branding),is_active=COALESCE($7,is_active),updated_at=now() WHERE id=$8 AND tenant_id=app_tenant_id() RETURNING id,name,is_active',
            [
              v.name?.trim() || null,
              v.welcomeMessage?.trim() || null,
              v.language?.trim() || null,
              v.instructions?.trim() || null,
              v.responseStyle?.trim() || null,
              v.branding ?? null,
              v.isActive ?? null,
              bot[2]
            ]
          )
        );
        return updated.rows[0] ? json(updated.rows[0]) : json({ error: 'NOT_FOUND' }, 404);
      }
      if (r.method === 'DELETE' && bot) {
        await s.database.withTenantScope(access, (c) =>
          c.query('DELETE FROM chatbots WHERE id=$1 AND tenant_id=app_tenant_id()', [bot[2]])
        );
        return json({ ok: true }, 204);
      }
    } catch {
      return json({ error: 'FORBIDDEN' }, 403);
    }
  }
  if (col || item || invite) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    try {
      if (r.method !== 'GET' && (!csrf(r) || (await limited('membership', 30))))
        return json({ error: 'CSRF_INVALID' }, 403);
      if (col?.[1] && r.method === 'GET') return json(await s.memberships.list(principal, col[1]));
      if (col?.[1] && r.method === 'POST' && body) {
        const v = body as { email?: string; role?: string };
        await s.memberships.add(principal, col[1], v.email ?? '', v.role ?? '');
        return json({ ok: true }, 201);
      }
      if (invite?.[1] && r.method === 'POST' && body) {
        const v = body as { email?: string; role?: string };
        await s.memberships.invite(principal, invite[1], v.email ?? '', v.role ?? '', s.mail);
        return json({ ok: true }, 201);
      }
      if (item?.[1] && r.method === 'PATCH' && body) {
        const v = body as { role?: string; suspended?: boolean };
        if (v.suspended) await s.memberships.suspend(principal, item[1], item[2]!);
        else await s.memberships.updateRole(principal, item[1], item[2]!, v.role ?? '');
        return json({ ok: true });
      }
      if (item?.[1] && r.method === 'DELETE') {
        await s.memberships.remove(principal, item[1], item[2]!);
        return json({ ok: true }, 204);
      }
    } catch {
      return json({ error: 'FORBIDDEN' }, 403);
    }
  }
  return json({ error: 'NOT_FOUND' }, 404);
}
