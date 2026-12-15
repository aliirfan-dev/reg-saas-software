import { previewSite, hasWidget } from './website-content.js';
import { websiteUrl, fetchPublicPage } from './demo-website.js';
import { listLeads, editLead, saveScoring } from './lead-management.js';
import { z } from 'zod';
import { eventSettings } from './event-delivery.js';
import { manageMcp, oauth } from './mcp-auth.js';
import { mcpRequest } from './mcp-server.js';
import { workflows } from './workflows.js';
import { handleDemos } from './prospect-demos.js';
import { customerHealth, capacitySummary, ownerObservations } from './customer-health.js';
import { publishedArticles, editArticles } from './product-knowledge.js';
import { referrals } from './referrals.js';
import { ticketAction } from './support-triage.js';
import { customerProfile } from './customer-profile.js';
import { agentRevisions } from './agent-revisions.js';
import { chatbotDiagnostics } from './chatbot-diagnostics.js';
import { comparePlans } from './billing/recommendations.js';
import {
  gatewayId,
  openCheckout,
  receiveCheckout,
  type HostedGateway
} from './billing/checkout.js';
import { verifyWorkspaceEmail } from './email-verification.js';
import { verifyPhone, type MobileDelivery } from './phone-verification.js';
import { manageAgentAccess, verifiedAccount } from './agent-access.js';
import { handleSupport } from './support.js';
import { workspaceSummary } from './workspace-summary.js';
import { workspaceActivity } from './workspace-activity.js';
import {
  recordIssue,
  allocate,
  billingWrite,
  changeTerm,
  lifecycleInput
} from './billing/manual.js';
import { logEvent } from './operations.js';
import { MailDeliveryError } from './mail.js';
import { EmailSchema } from '@rag/shared';
import { effectiveStatus, getEntitlement } from './billing/entitlements.js';
import { hashPassword, hashToken } from '@rag/security';
import { AuthenticationService, cookieValue } from './auth.js';
import {
  billingId,
  invoiceInput,
  nextPeriod,
  paymentInput,
  planChanges,
  planInput,
  subscriptionInput
} from './billing-input.js';
import { MembershipService, type MailAdapter } from './memberships.js';
import { createCsrfToken, validCsrf, type PostgresRateLimiter } from './security.js';
import type { ApiConfig } from './config.js';
import { documentLockKey, type Database, type ScopedClient } from '@rag/database';
import {
  approvedProviderDestination,
  ProviderError,
  validateDocument,
  type PrivateObjectStorage,
  type ProviderResolver
} from '@rag/rag';
import { encryptCredential } from '@rag/security';
import type { DocumentQueue } from './document-queue.js';
import { RagServiceError, type RagService } from './rag-service.js';
import { listAudit, listTenants, tenantUsage, uuidPattern } from './admin-directory.js';
import {
  createMemory,
  createValidatedMemory,
  deleteMemory,
  listMemories,
  memoryInput,
  updateMemory
} from './persistent-memory.js';

function validWidgetOrigin(value: string) {
  try {
    const u = new URL(value);
    return (
      (u.protocol === 'https:' ||
        (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) &&
      u.origin === value &&
      !u.hostname.includes('*')
    );
  } catch {
    return false;
  }
}
type Services = {
  readPublicPage?: typeof fetchPublicPage;
  mobile?: MobileDelivery;
  checkout?: HostedGateway;
  auth: AuthenticationService;
  memberships: MembershipService;
  limiter: PostgresRateLimiter;
  mail: MailAdapter;
  config?: Pick<ApiConfig, 'NODE_ENV' | 'APP_BASE_URL'> & { API_BASE_URL?: string };
  database: Database;
  storage?: PrivateObjectStorage | undefined;
  documentQueue?: DocumentQueue | undefined;
  providers?: ProviderResolver | undefined;
  monitor?: (scope: { tenantId: string; userId: string }) => Promise<unknown>;
  rag?: RagService | undefined;
};
const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
const readCookie = (r: Request, n: string) =>
  r.headers.get('cookie')?.match(new RegExp(`(?:^|;\\s*)${n}=([^;]+)`))?.[1] ?? null;
const csrf = (r: Request) => validCsrf(readCookie(r, 'csrf'), r.headers.get('x-csrf-token'));
const uploadedFile = (value: FormDataEntryValue | null): value is File =>
  typeof value === 'object' &&
  value !== null &&
  typeof value.name === 'string' &&
  typeof value.type === 'string' &&
  typeof value.size === 'number' &&
  typeof value.arrayBuffer === 'function';

class PlanLimitError extends Error {
  constructor(readonly resource: string) {
    super('PLAN_LIMIT_EXCEEDED');
  }
}

const assistantSettings = z.strictObject({
  name: z.string().trim().min(1).max(120),
  welcomeMessage: z.string().trim().min(1).max(500).optional(),
  language: z
    .string()
    .max(32)
    .regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
    .optional(),
  instructions: z.string().max(8000).optional(),
  responseStyle: z.enum(['professional', 'concise', 'friendly', 'technical']).optional(),
  branding: z.record(z.string(), z.unknown()).optional(),
  chatProviderCredentialId: z.uuid().nullable().optional()
});
const assistantPatch = assistantSettings
  .partial()
  .extend({
    isActive: z.boolean().optional(),
    allowedDomains: z.array(z.string()).max(100).optional(),
    workspaceMemoryEnabled: z.boolean().optional(),
    personalMemoryEnabled: z.boolean().optional(),
    autoMemoryCaptureEnabled: z.boolean().optional()
  })
  .refine((value) => Object.keys(value).length > 0);
type Resource = 'chatbots' | 'documents' | 'storageBytes';
async function enforcePlanLimits(
  client: ScopedClient,
  additions: ReadonlyArray<readonly [Resource, number]>
) {
  // Uploads lock documents then storage before evaluating one authoritative plan.
  for (const [resource] of additions) {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext(app_tenant_id()::text || ':' || $1))",
      [resource]
    );
  }
  const { subscription: current, allowed } = await getEntitlement(client);
  if (!allowed) throw new PlanLimitError('subscription');
  if (!current) return;
  const limits = current.limits;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return;
  for (const [resource, addition] of additions) {
    const limit = (limits as Record<string, unknown>)[resource];
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0) continue;
    const column = resource === 'chatbots' ? 'chatbots' : 'documents';
    const aggregate = resource === 'storageBytes' ? 'COALESCE(sum(byte_size),0)' : 'count(*)';
    const filter = resource === 'chatbots' ? '' : ' WHERE deleted_at IS NULL';
    const used = await client.query<{ value: string }>(
      `SELECT ${aggregate}::text AS value FROM ${column}${filter}`
    );
    if (Number(used.rows[0]?.value ?? 0) + addition > limit) throw new PlanLimitError(resource);
  }
}

export async function handleApiRequest(r: Request, s: Services): Promise<Response> {
  const url = new URL(r.url);
  const api = s.config?.API_BASE_URL ?? url.origin;
  if (url.pathname.startsWith('/.well-known/') || url.pathname.startsWith('/oauth/')) {
    const address = r.headers.get('x-forwarded-for') ?? 'local';
    if (!(await s.limiter.allow(`mcp-oauth:${url.pathname}:${address}`, 120)))
      return json({ error: 'RATE_LIMITED' }, 429, { 'retry-after': '60' });
    return oauth(r, s.database, api, s.config?.APP_BASE_URL ?? api, s.auth);
  }
  if (url.pathname === '/mcp') {
    if (
      await s.limiter
        .allow(`mcp:${r.headers.get('x-forwarded-for') ?? 'local'}`, 60)
        .then((ok) => !ok)
    )
      return json({ error: 'RATE_LIMITED' }, 429);
    return mcpRequest(r, s.database, api, s.providers);
  }
  const originHeader = r.headers.get('origin');
  if (
    s.config?.NODE_ENV === 'production' &&
    !url.pathname.startsWith('/v1/public/') &&
    originHeader &&
    originHeader !== s.config.APP_BASE_URL
  )
    return json({ error: 'ORIGIN_FORBIDDEN' }, 403);
  const gateway = gatewayId(
    s.checkout,
    s.config?.NODE_ENV === 'production' || process.env.NODE_ENV === 'production'
  );
  if (url.pathname === '/v1/billing/settlement' && r.method === 'POST') {
    if (!gateway || !s.checkout) return json({ error: 'CHECKOUT_UNAVAILABLE' }, 503);
    if (
      !(await s.limiter.allow('settlement:' + (r.headers.get('x-forwarded-for') ?? 'local'), 120))
    )
      return json({ error: 'RATE_LIMITED' }, 429);
    return receiveCheckout(s.database, s.checkout, gateway, r);
  }
  let body: unknown = {};
  if (
    !['GET', 'HEAD'].includes(r.method) &&
    !r.headers.get('content-type')?.includes('multipart/form-data') &&
    !url.pathname.startsWith('/oauth/') &&
    url.pathname !== '/mcp'
  ) {
    const raw = await r.text();
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      return json({ error: 'INVALID_INPUT' }, 400);
    }
  }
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
  if (r.method === 'POST' && ['/v1/auth/register', '/v1/auth/login'].includes(url.pathname)) {
    const signup = url.pathname.endsWith('/register');
    if (signup && r.headers.get('origin') && r.headers.get('origin') !== s.config?.APP_BASE_URL)
      return json({ error: 'ORIGIN_FORBIDDEN' }, 403);
    if (signup && r.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json')
      return json({ error: 'INVALID_INPUT' }, 415);
    if (await limited(signup ? 'signup' : 'login', 10)) return json({ error: 'RATE_LIMITED' }, 429);
    const v = body as { email?: unknown; password?: unknown; workspace?: unknown } | null;
    if (!v || typeof v.email !== 'string' || typeof v.password !== 'string')
      return json({ error: 'INVALID_INPUT' }, 400);
    if (
      signup &&
      (!EmailSchema.safeParse(v.email).success ||
        v.password.length < 12 ||
        v.password.length > 256 ||
        typeof v.workspace !== 'string' ||
        !v.workspace.trim() ||
        v.workspace.trim().length > 120)
    )
      return json({ error: 'INVALID_INPUT' }, 400);
    const session = signup
      ? await s.auth.register(v.email, v.password, (v.workspace as string).trim())
      : await s.auth.login(v.email, v.password);
    if (!session)
      return signup
        ? json({ error: 'SIGNUP_UNAVAILABLE' }, 409)
        : json({ error: 'INVALID_CREDENTIALS' }, 401);
    const c = createCsrfToken();
    const secure = s.config?.NODE_ENV === 'production' ? '; Secure' : '';
    const response = json({ ok: true }, signup ? 201 : 200, cors());
    response.headers.append(
      'set-cookie',
      `session=${encodeURIComponent(session.token)}; HttpOnly${secure}; SameSite=Lax; Path=/`
    );
    response.headers.append('set-cookie', `csrf=${c}${secure}; SameSite=Lax; Path=/`);
    return response;
  }
  if (r.method === 'OPTIONS') {
    // The widget sends JSON, so browsers preflight its cross-origin POST.  The
    // tenant-configured origin must be checked here too; a wildcard would make
    // the public runtime callable from arbitrary sites.
    const publicMatch = url.pathname.match(
      /^\/v1\/public\/chatbots\/([^/]+)(?:\/(?:messages|leads|startup))?$/
    );
    if (publicMatch) {
      const lookup = await s.database.query<{ allowed_domains: string[] }>(
        'SELECT allowed_domains FROM public_chatbot_lookup($1)',
        [publicMatch[1]]
      );
      const origin = r.headers.get('origin');
      const domains = lookup.rows[0]?.allowed_domains;
      if (
        !origin ||
        (s.config?.NODE_ENV === 'production' && !validWidgetOrigin(origin)) ||
        !Array.isArray(domains) ||
        !domains.includes(origin)
      )
        return json({ error: 'ORIGIN_FORBIDDEN' }, 403);
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': origin,
          'access-control-allow-methods': 'GET,POST',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '600',
          vary: 'Origin'
        }
      });
    }
    return new Response(null, {
      status: 204,
      headers: {
        ...cors(),
        'access-control-allow-methods': 'GET,POST,PATCH,DELETE',
        'access-control-allow-headers': 'content-type,x-csrf-token'
      }
    });
  }
  if (r.method === 'POST' && url.pathname === '/v1/auth/password-reset/request' && body) {
    if (await limited('reset', 5)) return json({ error: 'RATE_LIMITED' }, 429);
    const email = (body as { email?: unknown }).email;
    const origin = s.config?.APP_BASE_URL;
    if (!origin) return json({ error: 'MAIL_UNAVAILABLE' }, 503);
    if (typeof email === 'string') {
      // Acknowledge the request independently of recipient existence and SMTP latency.
      void s.auth
        .requestPasswordReset(email, s.mail, origin)
        .catch((error) => logEvent('error', 'password_reset.error', { error }));
    }
    return json({ ok: true }, 202);
  }
  if (r.method === 'POST' && url.pathname === '/v1/auth/password-reset/confirm' && body) {
    if (await limited('reset-confirm', 5)) return json({ error: 'RATE_LIMITED' }, 429);
    const v = body as { token?: string; password?: string };
    return typeof v.token === 'string' &&
      v.token.length > 0 &&
      typeof v.password === 'string' &&
      v.password.length >= 12 &&
      v.password.length <= 1024 &&
      (await s.auth.resetPassword(v.token, await hashPassword(v.password)))
      ? json({ ok: true })
      : json({ error: 'INVALID_RESET_TOKEN' }, 400);
  }
  if (r.method === 'POST' && url.pathname === '/v1/invitations/accept' && body) {
    if (await limited('invite-accept', 5)) return json({ error: 'RATE_LIMITED' }, 429);
    const v = body as { token?: string; password?: string };
    const session = cookieValue(r.headers.get('cookie') ?? undefined);
    const actor = session ? await s.auth.principal(session) : null;
    if (session && (!actor || !csrf(r))) return json({ error: 'FORBIDDEN' }, 403);
    return typeof v.token === 'string' &&
      v.token.length > 0 &&
      (actor ||
        (typeof v.password === 'string' && v.password.length >= 12 && v.password.length <= 1024)) &&
      (await s.memberships.acceptInvitation(v.token, v.password ?? '', actor?.userId ?? null))
      ? json({ ok: true })
      : json({ error: 'INVALID_INVITATION' }, 400);
  }
  const publicBot = url.pathname.match(/^\/v1\/public\/chatbots\/([^/]+)$/);
  const publicMessage = url.pathname.match(/^\/v1\/public\/chatbots\/([^/]+)\/messages$/);
  const publicLead = url.pathname.match(/^\/v1\/public\/chatbots\/([^/]+)\/leads$/);
  const publicProof = url.pathname.match(/^\/v1\/public\/chatbots\/([^/]+)\/startup$/);
  if (publicBot || publicMessage || publicLead || publicProof) {
    const publicId = (publicBot ?? publicMessage ?? publicLead ?? publicProof)![1]!;
    if (!uuidPattern.test(publicId)) return json({ error: 'NOT_FOUND' }, 404);
    const record = await s.database.query<{
      id: string;
      tenant_id: string;
      public_id: string;
      name: string;
      welcome_message: string;
      language: string;
      response_style: string;
      branding: unknown;
      suggested_prompts: unknown;
      allowed_domains: string[];
    }>('SELECT * FROM public_chatbot_lookup($1)', [publicId]);
    const bot = record.rows[0];
    if (!bot) return json({ error: 'NOT_FOUND' }, 404);
    const origin = r.headers.get('origin');
    const allowed = Array.isArray(bot.allowed_domains) ? bot.allowed_domains : [];
    if (
      !origin ||
      (s.config?.NODE_ENV === 'production' && !validWidgetOrigin(origin)) ||
      !allowed.some((entry) => entry === origin)
    )
      return json({ error: 'ORIGIN_FORBIDDEN' }, 403);
    const publicCors = {
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'false',
      vary: 'Origin'
    };
    if (r.method === 'POST' && publicProof) {
      if (await limited('widget-observation:' + publicId, 20))
        return json({ error: 'RATE_LIMITED' }, 429, publicCors);
      const input = z.strictObject({ challenge: z.uuid() }).safeParse(body);
      if (!input.success) return json({ error: 'INVALID_INPUT' }, 400, publicCors);
      await s.database.withTransaction(async (c) => {
        await c.query("SELECT set_config('app.tenant_id',$1,true)", [bot.tenant_id]);
        await c.query(
          `WITH used AS(
 UPDATE widget_checks SET observed_at=clock_timestamp() WHERE tenant_id=app_tenant_id() AND chatbot_id=$1 AND public_id=$2 AND origin=$3 AND digest=$4 AND observed_at IS NULL AND expires_at>clock_timestamp()
 AND EXISTS(SELECT 1 FROM public_chatbot_lookup($2) WHERE id=$1 AND tenant_id=app_tenant_id() AND allowed_domains ? $3)
 RETURNING tenant_id,chatbot_id)
 INSERT INTO audit_logs(tenant_id,action,target_type,target_id) SELECT tenant_id,'widget.observed','chatbot',chatbot_id FROM used`,
          [bot.id, publicId, origin, hashToken(input.data.challenge)]
        );
      });
      return new Response(null, { status: 204, headers: publicCors });
    }
    if (r.method === 'GET' && publicBot)
      return json(
        {
          publicId: bot.public_id,
          name: bot.name,
          welcomeMessage: bot.welcome_message,
          language: bot.language,
          responseStyle: bot.response_style,
          branding: bot.branding,
          suggestedPrompts: bot.suggested_prompts
        },
        200,
        publicCors
      );
    if (r.method === 'POST' && publicMessage) {
      if (await limited(`public:${publicId}`, 30))
        return json({ error: 'RATE_LIMITED' }, 429, publicCors);
      const supplied = (body as { question?: unknown } | null)?.question;
      const question = typeof supplied === 'string' ? supplied.trim() : '';
      if (!question || question.length > 4000 || !s.rag)
        return json({ error: 'INVALID_INPUT' }, 400, publicCors);
      const systemUserId = '00000000-0000-4000-8000-000000000000';
      const conversation = await s.database.withTenantScope(
        { tenantId: bot.tenant_id, userId: systemUserId },
        async (c) => {
          const created = await c.query<{ id: string }>(
            'INSERT INTO conversations (tenant_id,chatbot_id) VALUES (app_tenant_id(),$1) RETURNING id',
            [bot.id]
          );
          await c.query(
            "INSERT INTO messages (tenant_id,conversation_id,role,content) VALUES (app_tenant_id(),$1,'user',$2)",
            [created.rows[0]!.id, question]
          );
          return created.rows[0]!.id;
        }
      );
      try {
        const answer = await s.rag.answer({
          tenantId: bot.tenant_id,
          userId: systemUserId,
          chatbotId: bot.id,
          question
        });
        if (answer.status === 'answered')
          await s.database.withTenantScope({ tenantId: bot.tenant_id, userId: systemUserId }, (c) =>
            c.query(
              "INSERT INTO messages (tenant_id,conversation_id,role,content) VALUES (app_tenant_id(),$1,'assistant',$2)",
              [conversation, answer.answer]
            )
          );
        return json({ conversationId: conversation, ...answer }, 200, publicCors);
      } catch (error) {
        if (
          error instanceof RagServiceError &&
          ['USAGE_QUOTA_EXCEEDED', 'PROVIDER_RATE_LIMITED'].includes(error.code)
        )
          return json({ error: error.code }, 429, publicCors);
        return json({ error: 'CHAT_UNAVAILABLE' }, 422, publicCors);
      }
    }
    if (r.method === 'POST' && publicLead) {
      if (await limited(`public-lead:${publicId}`, 10))
        return json({ error: 'RATE_LIMITED' }, 429, publicCors);
      const value = body as {
        conversationId?: string;
        email?: string;
        name?: string;
        consent?: boolean;
      } | null;
      if (
        (value?.email != null && typeof value.email !== 'string') ||
        (value?.name != null && typeof value.name !== 'string') ||
        (value?.conversationId != null &&
          (typeof value.conversationId !== 'string' || !uuidPattern.test(value.conversationId)))
      )
        return json({ error: 'INVALID_INPUT' }, 400, publicCors);
      const email = value?.email?.trim().toLowerCase() || null;
      const name = value?.name?.trim() || null;
      if (
        value?.consent !== true ||
        (!email && !name) ||
        (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) ||
        (name && name.length > 160)
      )
        return json({ error: 'INVALID_LEAD_CONSENT' }, 400, publicCors);
      const created = await s.database.withTenantScope(
        { tenantId: bot.tenant_id, userId: '00000000-0000-4000-8000-000000000000' },
        async (c) => {
          let conversationId: string | null = null;
          if (value.conversationId) {
            const conversation = await c.query(
              'SELECT id FROM conversations WHERE id=$1 AND chatbot_id=$2 AND tenant_id=app_tenant_id()',
              [value.conversationId, bot.id]
            );
            if (!conversation.rows[0]) return null;
            conversationId = value.conversationId;
          }
          await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
            JSON.stringify([
              'public-lead',
              bot.tenant_id,
              bot.id,
              conversationId,
              email,
              email ? null : name
            ])
          ]);
          const existing = await c.query(
            'SELECT id FROM leads WHERE chatbot_id=$1 AND conversation_id IS NOT DISTINCT FROM $2 AND email IS NOT DISTINCT FROM $3 AND ($3::text IS NOT NULL OR name=$4)',
            [bot.id, conversationId, email, name]
          );
          if (existing.rows[0]) return false;
          return c.query(
            'INSERT INTO leads (tenant_id,chatbot_id,conversation_id,email,name,consented_at) VALUES (app_tenant_id(),$1,$2,$3,$4,now()) RETURNING id',
            [bot.id, conversationId, email, name]
          );
        }
      );
      return created === null
        ? json({ error: 'CONVERSATION_NOT_FOUND' }, 404, publicCors)
        : created === false
          ? json({ error: 'DUPLICATE_LEAD' }, 409, publicCors)
          : json({ ok: true }, 201, publicCors);
    }
    return json({ error: 'NOT_FOUND' }, 404, publicCors);
  }
  const library = url.pathname.match(/^\/v1\/agents\/tenants\/([^/]+)\/product-knowledge$/);
  if (library && r.method === 'GET') {
    if (await limited('agent.knowledge', 60)) return json({ error: 'RATE_LIMITED' }, 429);
    const tenantId = library[1]!,
      key = r.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    if (!uuidPattern.test(tenantId) || !key) return json({ error: 'AGENT_ACCESS_DENIED' }, 403);
    return s.database.withTenantScope(
      { tenantId, userId: '00000000-0000-4000-8000-000000000000' },
      async (c) => {
        const active = await c.query(
          "SELECT a.id FROM support_agents a JOIN tenants t ON t.id=a.tenant_id WHERE a.tenant_id=app_tenant_id() AND a.scope='knowledge:read' AND a.token_hash=$1 AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at>clock_timestamp()) AND t.status NOT IN ('suspended','deleting','cancelled') FOR SHARE OF a",
          [hashToken(key)]
        );
        if (!active.rows.length) return json({ error: 'AGENT_ACCESS_DENIED' }, 403);
        return publishedArticles(c, url.searchParams);
      }
    );
  }
  const accountRead = url.pathname.match(
    /^\/v1\/agents\/customers\/CUS-([^/]+)\/(account|billing|tickets|tickets\/escalate|health|payments|usage|crm)$/i
  );
  if (accountRead) {
    if (r.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (await limited('agent.account', 30)) return json({ error: 'RATE_LIMITED' }, 429);
    const tenant = accountRead[1]!;
    const bearer = r.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    if (!uuidPattern.test(tenant) || !bearer) return json({ error: 'AGENT_ACCESS_DENIED' }, 403);
    return s.database.withTenantScope(
      { tenantId: tenant, userId: '00000000-0000-4000-8000-000000000000' },
      (c) => verifiedAccount(c, bearer, body, accountRead[2]!.toLowerCase())
    );
  }
  const token = cookieValue(r.headers.get('cookie') ?? undefined);
  const principal = token ? await s.auth.principal(token) : null;
  const proof = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/website\/(challenge|observation)$/);
  if (proof) {
    const tenantId = proof[1]!;
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    const start = proof[2] === 'challenge';
    if (
      !(await s.limiter.allow(
        'widget-check:' + proof[2] + ':' + tenantId + ':' + principal.userId,
        start ? 10 : 60
      ))
    )
      return json({ error: 'RATE_LIMITED' }, 429);
    const input = z
      .strictObject({
        chatbotId: z.uuid(),
        origin: z.string().max(512).startsWith('https://').refine(validWidgetOrigin),
        challenge: z.uuid().optional()
      })
      .safeParse(body);
    if (!input.success || start === !!input.data.challenge)
      return json({ error: 'INVALID_INPUT' }, 400);
    const { chatbotId, origin } = input.data;
    const challenge = input.data.challenge ?? crypto.randomUUID();
    const result = await s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
      c.query(
        start
          ? `INSERT INTO widget_checks(tenant_id,chatbot_id,owner_id,public_id,origin,digest,expires_at)
 SELECT app_tenant_id(),id,app_user_id(),public_id,$2,$3,clock_timestamp()+interval '5 minutes'
 FROM chatbots WHERE tenant_id=app_tenant_id() AND id=$1 AND allowed_domains ? $2 AND is_active AND archived_at IS NULL
 ON CONFLICT(tenant_id,chatbot_id) DO UPDATE SET owner_id=excluded.owner_id,public_id=excluded.public_id,origin=excluded.origin,digest=excluded.digest,expires_at=excluded.expires_at,observed_at=NULL RETURNING expires_at`
          : `SELECT w.observed_at FROM widget_checks w JOIN chatbots b ON b.tenant_id=w.tenant_id AND b.id=w.chatbot_id AND b.public_id=w.public_id
 WHERE w.tenant_id=app_tenant_id() AND w.owner_id=app_user_id() AND w.chatbot_id=$1 AND w.origin=$2 AND w.digest=$3 AND w.expires_at>clock_timestamp() AND b.is_active AND b.archived_at IS NULL AND b.allowed_domains ? $2`,
        [chatbotId, origin, hashToken(challenge)]
      )
    );
    if (!result.rows.length) return json({ error: 'CHECK_UNAVAILABLE' }, 409);
    return json(
      start
        ? { challenge, expiresAt: result.rows[0]!.expires_at }
        : { observedAt: result.rows[0]!.observed_at },
      200,
      { 'cache-control': 'private, no-store' }
    );
  }
  const site = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/website\/(preview|verify)$/);
  if (site) {
    const tenantId = site[1]!;
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (!(await s.limiter.allow('website:' + tenantId, 20)))
      return json({ error: 'RATE_LIMITED' }, 429);
    const verify = site[2] === 'verify';
    const parsed = z
      .strictObject({
        url: z.string().max(1024),
        authorized: z.literal(true),
        chatbotId: z.uuid().optional()
      })
      .safeParse(body);
    if (!parsed.success || verify !== !!parsed.data.chatbotId)
      return json({ error: 'INVALID_INPUT' }, 400);
    let page: URL;
    try {
      page = websiteUrl(parsed.data.url);
    } catch {
      return json({ error: 'INVALID_WEBSITE' }, 400);
    }
    const read = s.readPublicPage ?? fetchPublicPage;
    const headers = { 'cache-control': 'private, no-store' };
    if (!verify) {
      try {
        return json(await previewSite(page.href, r.signal, read), 200, headers);
      } catch {
        return json({ error: 'PAGE_UNAVAILABLE' }, 422);
      }
    }
    const scope = { tenantId, userId: principal.userId };
    const bot = (
      await s.database.withTenantScope(scope, (c) =>
        c.query(
          'SELECT public_id FROM chatbots WHERE tenant_id=app_tenant_id() AND id=$1 AND is_active AND archived_at IS NULL AND allowed_domains ? $2',
          [parsed.data.chatbotId, page.origin]
        )
      )
    ).rows[0];
    if (!bot) return json({ error: 'WIDGET_ORIGIN_UNAVAILABLE' }, 409);
    if (!s.config?.APP_BASE_URL || !s.config.API_BASE_URL)
      return json({ error: 'UNCONFIGURED' }, 503);
    let found = false;
    try {
      const html = (await read(page.href, undefined, undefined, r.signal)).html;
      if (!html) throw Error();
      found = hasWidget(html, s.config.APP_BASE_URL, s.config.API_BASE_URL, bot.public_id);
    } catch {
      return json({ error: 'PAGE_UNAVAILABLE' }, 422);
    }
    const check = await s.database.withTenantScope(scope, (c) =>
      c.query(
        "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) SELECT app_tenant_id(),app_user_id(),$3,'chatbot',id FROM chatbots WHERE tenant_id=app_tenant_id() AND id=$1 AND is_active AND archived_at IS NULL AND allowed_domains ? $2 AND public_id=$4 RETURNING created_at",
        [
          parsed.data.chatbotId,
          page.origin,
          found ? 'widget.snippet_found' : 'widget.snippet_missing',
          bot.public_id
        ]
      )
    );
    if (!check.rows[0]) return json({ error: 'WIDGET_ORIGIN_UNAVAILABLE' }, 409);
    return json({ found, checkedAt: check.rows[0].created_at }, 200, headers);
  }
  const checkout = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/billing\/checkout$/);
  if (checkout) {
    const tenantId = checkout[1]!;
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('checkout:' + tenantId, 12)) return json({ error: 'RATE_LIMITED' }, 429);
    if (!gateway || !s.checkout) return json({ error: 'CHECKOUT_UNAVAILABLE' }, 503);
    return openCheckout(
      s.database,
      { tenantId, userId: principal.userId },
      s.checkout,
      gateway,
      body
    );
  }
  const mcpManage = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/mcp(?:\/(revoke))?$/);
  if (mcpManage) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = mcpManage[1]!,
      operation = mcpManage[2] ?? 'list';
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method !== (operation === 'list' ? 'GET' : 'POST'))
      return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (operation !== 'list' && !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('mcp-manage:' + tenantId, 30)) return json({ error: 'RATE_LIMITED' }, 429);
    return s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
      manageMcp(c, { tenantId, userId: principal.userId }, operation, body, api)
    );
  }
  if (r.method === 'GET' && url.pathname === '/v1/admin/operations') {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    const tenantId = url.searchParams.get('tenant');
    if (!tenantId || !uuidPattern.test(tenantId)) return json({ error: 'INVALID_INPUT' }, 400);
    try {
      const result = await s.monitor?.({ tenantId, userId: principal.userId });
      return result
        ? json(result, 200, { 'cache-control': 'no-store' })
        : json({ error: 'MONITOR_UNAVAILABLE' }, 503);
    } catch (error) {
      logEvent('error', 'http.failure', { status: 503, error });
      return json({ error: 'MONITOR_UNAVAILABLE' }, 503);
    }
  }
  const providerTest = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/providers\/test$/);
  if (providerTest && r.method === 'POST') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = providerTest[1]!;
    if (!principal.isSuperAdmin && principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r) || (await limited('provider-test', 5)))
      return json({ error: 'CSRF_INVALID' }, 403);
    const value = body as {
      kind?: 'chat' | 'embedding';
      provider?: string;
      model?: string;
      secret?: string;
      baseUrl?: string;
      timeoutMs?: number;
    };
    if (!value.kind || !value.provider || !value.model || !value.secret || !s.providers)
      return json({ error: 'INVALID_INPUT' }, 400);
    try {
      approvedProviderDestination(value.provider, value.baseUrl);
      const provider = s.providers.resolve({
        provider: value.provider,
        configuration: { baseUrl: value.baseUrl, timeoutMs: value.timeoutMs }
      });
      if (value.kind === 'embedding')
        await provider.embed({
          model: value.model,
          credential: value.secret,
          text: ['connection test']
        });
      else
        await provider.answer({
          model: value.model,
          credential: value.secret,
          instructions: 'Reply with a short confirmation.',
          question: 'Connection test',
          context: []
        });
      return json({ ok: true });
    } catch (error) {
      if (error instanceof ProviderError) {
        const detail =
          error.code === 'HTTP_ERROR' && error.status ? 'HTTP ' + error.status : error.code;
        logEvent('warn', 'provider.test_error', { status: error.status ?? 422 });
        return json({ error: 'PROVIDER_CONNECTION_FAILED: ' + detail }, 422);
      }
      return json({ error: 'PROVIDER_CONNECTION_FAILED' }, 422);
    }
  }
  const providerItem = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/providers\/([^/]+)$/);
  if (providerItem && ['PATCH', 'DELETE'].includes(r.method)) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = providerItem[1]!;
    if (!principal.isSuperAdmin && principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r) || (await limited('provider', 10))) return json({ error: 'CSRF_INVALID' }, 403);
    if (r.method === 'DELETE') {
      const removed = await s.database.withTenantScope(
        { tenantId, userId: principal.userId },
        async (c) => {
          const used = await c.query(
            'SELECT 1 FROM chatbots WHERE tenant_id=app_tenant_id() AND chat_provider_credential_id=$1 LIMIT 1',
            [providerItem[2]]
          );
          if (used.rows.length) return 'in_use' as const;
          const result = await c.query(
            'DELETE FROM provider_credentials WHERE id=$1 AND tenant_id=app_tenant_id() RETURNING id',
            [providerItem[2]]
          );
          return result.rows.length ? ('deleted' as const) : ('missing' as const);
        }
      );
      if (removed === 'in_use') return json({ error: 'PROVIDER_CONFIGURATION_IN_USE' }, 409);
      return removed === 'deleted' ? json({ ok: true }, 204) : json({ error: 'NOT_FOUND' }, 404);
    }
    const value = body as { model?: string; secret?: string; baseUrl?: string; timeoutMs?: number };
    if (!value.model?.trim()) return json({ error: 'INVALID_INPUT' }, 400);
    const model = value.model.trim();
    try {
      const result = await s.database.withTenantScope(
        { tenantId, userId: principal.userId },
        async (c) => {
          const existing = await c.query<{
            provider: string;
            encrypted_secret: Buffer;
            configuration: { baseUrl?: string };
          }>(
            'SELECT provider,encrypted_secret,configuration FROM provider_credentials WHERE id=$1 AND tenant_id=app_tenant_id() FOR UPDATE',
            [providerItem[2]]
          );
          if (!existing.rows[0]) return null;
          const baseUrl = value.baseUrl ?? existing.rows[0].configuration?.baseUrl;
          const destination = approvedProviderDestination(existing.rows[0].provider, baseUrl);
          if (
            !value.secret?.trim() &&
            destination !==
              approvedProviderDestination(
                existing.rows[0].provider,
                existing.rows[0].configuration?.baseUrl
              )
          )
            return 'credential_required' as const;
          if (s.providers)
            s.providers.resolve({
              provider: existing.rows[0].provider,
              configuration: { baseUrl, timeoutMs: value.timeoutMs }
            });
          return c.query(
            'UPDATE provider_credentials SET model=$1,encrypted_secret=$2,configuration=$3,validated_at=NULL,replaced_at=NULL WHERE id=$4 AND tenant_id=app_tenant_id() RETURNING id,kind,provider,model,configuration,validated_at,created_at',
            [
              model,
              value.secret ? encryptCredential(value.secret) : existing.rows[0].encrypted_secret,
              { baseUrl, timeoutMs: value.timeoutMs ?? undefined },
              providerItem[2]
            ]
          );
        }
      );
      if (result === 'credential_required') return json({ error: 'NEW_CREDENTIAL_REQUIRED' }, 422);
      return result?.rows[0] ? json(result.rows[0]) : json({ error: 'NOT_FOUND' }, 404);
    } catch {
      return json({ error: 'PROVIDER_CONFIGURATION_FAILED' }, 422);
    }
  }
  const providers = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/providers$/);
  if (providers) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = providers[1]!;
    if (!principal.isSuperAdmin && principal.memberships.get(tenantId) !== 'client_owner')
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
        timeoutMs?: number;
      };
      if (!v.kind || !v.provider || !v.model || !v.secret)
        return json({ error: 'INVALID_INPUT' }, 400);
      const secret = v.secret;
      if (!['openai', 'gemini', 'nvidia', 'openai-compatible'].includes(v.provider))
        return json({ error: 'UNSUPPORTED_PROVIDER' }, 400);
      try {
        approvedProviderDestination(v.provider, v.baseUrl);
        if (s.providers)
          s.providers.resolve({
            provider: v.provider,
            configuration: { baseUrl: v.baseUrl, timeoutMs: v.timeoutMs }
          });
        const result = await s.database.withTenantScope(
          { tenantId, userId: principal.userId },
          (c) =>
            c.query(
              'INSERT INTO provider_credentials (tenant_id,kind,provider,model,encrypted_secret,encryption_key_id,configuration) VALUES (app_tenant_id(),$1,$2,$3,$4,$5,$6) RETURNING id,kind,provider,model,configuration,validated_at',
              [
                v.kind,
                v.provider,
                v.model,
                encryptCredential(secret),
                'aes-256-gcm-v1',
                { baseUrl: v.baseUrl ?? undefined, timeoutMs: v.timeoutMs ?? undefined }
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
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('playground', 20)) return json({ error: 'RATE_LIMITED' }, 429);
    const input = z
      .strictObject({
        question: z.string().max(4000).trim().min(1),
        capturePersonalMemory: z.boolean().optional(),
        retrieval: z
          .strictObject({
            sourceId: z.uuid().optional(),
            maxChunks: z.number().int().min(1).max(8).optional(),
            includeMemories: z.boolean().optional()
          })
          .optional()
      })
      .safeParse(body);
    if (!input.success || !uuidPattern.test(botId) || !s.rag)
      return json({ error: 'INVALID_INPUT' }, 400);
    const v = input.data;
    if (
      v.capturePersonalMemory &&
      (v.retrieval?.sourceId || v.retrieval?.includeMemories === false)
    )
      return json({ error: 'INVALID_INPUT' }, 400);
    try {
      const question = v.question;
      const scope = { tenantId, userId: principal.userId };
      const answer = await s.rag.answer({
        ...scope,
        chatbotId: botId,
        question,
        capturePersonalMemory: v.capturePersonalMemory === true,
        ...(v.retrieval ? { retrieval: v.retrieval } : {})
      });
      const conversationId = await s.database.withTenantScope(scope, async (client) => {
        const created = await client.query<{ id: string }>(
          'INSERT INTO conversations(tenant_id,chatbot_id) SELECT app_tenant_id(),id FROM chatbots WHERE tenant_id=app_tenant_id() AND id=$1 RETURNING id',
          [botId]
        );
        const id = created.rows[0]?.id;
        if (!id) throw new RagServiceError('CHATBOT_UNAVAILABLE');
        await client.query(
          "INSERT INTO messages(tenant_id,conversation_id,role,content) VALUES(app_tenant_id(),$1,'user',$2)",
          [id, question]
        );
        if (answer.status === 'answered')
          await client.query(
            "INSERT INTO messages(tenant_id,conversation_id,role,content) VALUES(app_tenant_id(),$1,'assistant',$2)",
            [id, answer.answer]
          );
        return id;
      });
      return json({ ...answer, conversationId });
    } catch (error) {
      if (
        error instanceof RagServiceError &&
        ['USAGE_QUOTA_EXCEEDED', 'PROVIDER_RATE_LIMITED'].includes(error.code)
      )
        return json({ error: error.code }, 429);
      if (error instanceof RagServiceError)
        return json(
          { error: error.code },
          error.code === 'CHATBOT_UNAVAILABLE' || error.code === 'SOURCE_UNAVAILABLE' ? 404 : 422
        );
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
  const memoryCollection = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/memories$/);
  const memoryItem = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/memories\/([^/]+)$/);
  if (memoryCollection || memoryItem) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = memoryCollection?.[1] ?? memoryItem?.[1];
    const memoryId = memoryItem?.[2];
    const role = tenantId ? principal.memberships.get(tenantId) : undefined;
    if (!tenantId || !role) return json({ error: 'FORBIDDEN' }, 403);
    if (memoryId && !uuidPattern.test(memoryId)) return json({ error: 'INVALID_INPUT' }, 400);
    if (r.method !== 'GET') {
      if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
      if (await limited('memory:' + tenantId, 30)) return json({ error: 'RATE_LIMITED' }, 429);
    }
    const actor = { userId: principal.userId, canManageWorkspace: role === 'client_owner' };
    try {
      const parsedMemory = memoryInput.safeParse(body);
      if (
        parsedMemory.success &&
        parsedMemory.data.scope === 'workspace' &&
        !actor.canManageWorkspace
      )
        return json({ error: 'FORBIDDEN' }, 403);
      if (memoryItem && r.method === 'PATCH') {
        const existing = await s.database.withTenantScope(
          { tenantId, userId: principal.userId },
          (c) =>
            c.query<{ memory_scope: string }>(
              'SELECT memory_scope FROM agent_memories WHERE tenant_id=app_tenant_id() AND id=$1',
              [memoryId]
            )
        );
        if (
          !existing.rows[0] ||
          (existing.rows[0].memory_scope === 'workspace' && !actor.canManageWorkspace)
        )
          return json({ error: 'NOT_FOUND' }, 404);
      }
      const embedding =
        parsedMemory.success && s.rag && (memoryCollection || memoryItem)
          ? await s.rag.embedMemory(
              { tenantId, userId: principal.userId },
              parsedMemory.data.chatbotId ?? null,
              parsedMemory.data.title,
              parsedMemory.data.content
            )
          : null;
      return await s.database.withTenantScope({ tenantId, userId: principal.userId }, async (c) => {
        if (r.method === 'GET' && memoryCollection) {
          const limit = Number(url.searchParams.get('limit') ?? 100);
          const offset = Number(url.searchParams.get('offset') ?? 0);
          const search = url.searchParams.get('q') ?? '';
          if (
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 100 ||
            !Number.isInteger(offset) ||
            offset < 0 ||
            offset > 100000 ||
            search.length > 160
          )
            return json({ error: 'INVALID_INPUT' }, 400);
          return json(await listMemories(c, actor, { query: search, limit, offset }));
        }
        if (r.method === 'POST' && memoryCollection) {
          const result = parsedMemory.success
            ? await createValidatedMemory(c, actor, parsedMemory.data, embedding)
            : await createMemory(c, actor, body, embedding);
          if ('error' in result)
            return json({ error: result.error }, result.error === 'FORBIDDEN' ? 403 : 400);
          return json(result.memory, 201);
        }
        if (r.method === 'PATCH' && memoryItem) {
          const result = await updateMemory(c, actor, memoryId!, body, embedding);
          if ('error' in result)
            return json({ error: result.error }, result.error === 'FORBIDDEN' ? 403 : 404);
          return json(result.memory);
        }
        if (r.method === 'DELETE' && memoryItem)
          return (await deleteMemory(c, actor, memoryId!))
            ? json({ deleted: true })
            : json({ error: 'NOT_FOUND' }, 404);
        return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
      });
    } catch (error) {
      logEvent('error', 'http.failure', { status: 503, error });
      return json({ error: 'MEMORY_UNAVAILABLE' }, 503);
    }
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
  if (url.pathname === '/v1/admin/product-knowledge' && ['POST', 'GET'].includes(r.method)) {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    if (r.method === 'POST' && !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('knowledge.editor:' + principal.userId, 60))
      return json({ error: 'RATE_LIMITED' }, 429);
    return s.database.withTransaction((c) =>
      editArticles(c, r.method, url.searchParams, body, token!, principal.userId)
    );
  }
  if (url.pathname === '/v1/product-knowledge' && r.method === 'GET') {
    if (!principal || (!principal.isSuperAdmin && !principal.memberships.size))
      return json({ error: 'FORBIDDEN' }, 403);
    if (await limited('knowledge.reader:' + principal.userId, 60))
      return json({ error: 'RATE_LIMITED' }, 429);
    return s.database.withTransaction((c) => publishedArticles(c, url.searchParams));
  }
  if (url.pathname === '/v1/admin/plans') {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    if (r.method === 'GET')
      return json(
        await s.database
          .query(
            'SELECT id,name,billing_interval,amount_cents,currency,limits,is_active,created_at FROM plans ORDER BY amount_cents,name'
          )
          .then((result) => result.rows)
      );
    if (r.method === 'POST') {
      if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
      if (await limited('admin-plan', 20)) return json({ error: 'RATE_LIMITED' }, 429);
      const parsed = planInput.safeParse(body);
      if (!parsed.success) return json({ error: 'INVALID_INPUT' }, 400);
      const value = parsed.data;
      const created = await s.database.withTransaction(async (c) => {
        await c.query("SELECT set_config('app.plan_session_digest',$1,true)", [hashToken(token!)]);
        return c.query(
          'INSERT INTO plans (name,billing_interval,amount_cents,limits,currency) VALUES ($1,$2,$3,$4::jsonb,$5) ON CONFLICT (name) DO NOTHING RETURNING id,name,billing_interval,amount_cents,currency,limits,is_active,created_at',
          [
            value.name.trim(),
            value.billingInterval,
            value.amountCents,
            JSON.stringify(value.limits ?? {}),
            value.currency ?? null
          ]
        );
      });
      return created.rows[0]
        ? json(created.rows[0], 201)
        : json({ error: 'PLAN_NAME_IN_USE' }, 409);
    }
    return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
  }
  const adminPlan = url.pathname.match(/^\/v1\/admin\/plans\/([^/]+)$/);
  if (adminPlan && r.method === 'PATCH') {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('admin-plan', 20)) return json({ error: 'RATE_LIMITED' }, 429);
    const parsed = planChanges.safeParse(body);
    if (!parsed.success || !billingId.safeParse(adminPlan[1]).success)
      return json({ error: 'INVALID_INPUT' }, 400);
    const value = parsed.data;
    try {
      const updated = await s.database.withTransaction(async (c) => {
        await c.query("SELECT set_config('app.plan_session_digest',$1,true)", [hashToken(token!)]);
        return c.query(
          'UPDATE plans SET name=COALESCE($1,name),amount_cents=COALESCE($2,amount_cents),limits=COALESCE($3::jsonb,limits),is_active=COALESCE($4,is_active),billing_interval=COALESCE($6,billing_interval),currency=COALESCE($7,currency),updated_at=now() WHERE id=$5 RETURNING id,name,billing_interval,amount_cents,currency,limits,is_active,created_at',
          [
            value.name?.trim() || null,
            value.amountCents ?? null,
            value.limits === undefined ? null : JSON.stringify(value.limits),
            value.isActive ?? null,
            adminPlan[1],
            value.billingInterval ?? null,
            value.currency ?? null
          ]
        );
      });
      return updated.rows[0] ? json(updated.rows[0]) : json({ error: 'NOT_FOUND' }, 404);
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        return json({ error: 'PLAN_NAME_IN_USE' }, 409);
      throw error;
    }
  }
  const adminSubscription = url.pathname.match(/^\/v1\/admin\/tenants\/([^/]+)\/subscription$/);
  const adminBilling = url.pathname.match(/^\/v1\/admin\/tenants\/([^/]+)\/billing$/);
  if (adminBilling && r.method === 'GET') {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    const page = Number(url.searchParams.get('page') ?? '1');
    if (
      !billingId.safeParse(adminBilling[1]).success ||
      !Number.isInteger(page) ||
      page < 1 ||
      page > 100000
    )
      return json({ error: 'INVALID_INPUT' }, 400);
    const offset = (page - 1) * 25;
    const history = await s.database.withTenantScope(
      { tenantId: adminBilling[1]!, userId: principal.userId },
      async (c) => {
        const tenant = (await c.query('SELECT id,name FROM tenants WHERE id=app_tenant_id()'))
          .rows[0];
        if (!tenant) return null;
        const subscriptions = await c.query(
          `SELECT s.id,p.name AS plan_name,s.cancel_at_end,s.renew_manually_billed,s.revision,p.currency,s.billing_interval,s.starts_at,s.ends_at,
        ${effectiveStatus} AS status
        FROM subscriptions s LEFT JOIN plan_terms p ON (p.plan_id,p.revision)=(s.plan_id,s.revision)
        CROSS JOIN (SELECT statement_timestamp() AS at) instant WHERE s.tenant_id=app_tenant_id()
        ORDER BY s.created_at DESC,s.id LIMIT 26 OFFSET $1`,
          [offset]
        );
        const invoices = await c.query(
          `SELECT id,subscription_id,amount_cents,status,due_at,paid_at,notes,created_at,currency,line_items,paid_cents,credit_cents,outstanding_cents,(status='open' AND due_at<now()) AS overdue FROM billing_balances WHERE tenant_id=app_tenant_id() ORDER BY created_at DESC,id LIMIT 26 OFFSET $1`,
          [offset]
        );
        const issues = await c.query(
          'SELECT id,invoice_id,reason,created_at FROM billing_payment_issues WHERE tenant_id=app_tenant_id() ORDER BY created_at DESC,id LIMIT 26 OFFSET $1',
          [offset]
        );
        const credits = await c.query(
          'SELECT cr.id,cr.invoice_id,cr.amount_cents,cr.reason,i.currency,cr.created_at FROM billing_credits cr JOIN invoices i ON (i.tenant_id,i.id)=(cr.tenant_id,cr.invoice_id) WHERE cr.tenant_id=app_tenant_id() ORDER BY cr.created_at DESC,cr.id LIMIT 26 OFFSET $1',
          [offset]
        );
        const payments = await c.query(
          'SELECT p.id,p.invoice_id,p.amount_cents,p.reference,i.currency,p.created_at FROM payment_records p JOIN invoices i ON (i.tenant_id,i.id)=(p.tenant_id,p.invoice_id) WHERE p.tenant_id=app_tenant_id() ORDER BY p.created_at DESC,p.id LIMIT 26 OFFSET $1',
          [offset]
        );
        return {
          tenant,
          subscriptions: subscriptions.rows.slice(0, 25),
          invoices: invoices.rows.slice(0, 25),
          payments: payments.rows.slice(0, 25),
          issues: issues.rows.slice(0, 25),
          credits: credits.rows.slice(0, 25),
          hasNext: [subscriptions, invoices, payments, credits, issues].some(
            (result) => result.rows.length > 25
          )
        };
      }
    );
    return history ? json(history) : json({ error: 'NOT_FOUND' }, 404);
  }
  if (adminSubscription && r.method === 'POST') {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('admin-billing', 20)) return json({ error: 'RATE_LIMITED' }, 429);
    const parsed = subscriptionInput.safeParse(body);
    if (!parsed.success || !billingId.safeParse(adminSubscription[1]).success)
      return json({ error: 'INVALID_INPUT' }, 400);
    const value = parsed.data;
    return billingWrite(
      s.database,
      { tenantId: adminSubscription[1]!, userId: principal.userId },
      r,
      value,
      async (c) => {
        const tenant = await c.query('SELECT id FROM tenants WHERE id=app_tenant_id() FOR UPDATE');
        if (!tenant.rows[0]) return json({ error: 'NOT_FOUND' }, 404);
        const plan = await c.query<{
          id: string;
          currency: string | null;
          billing_interval: 'monthly' | 'yearly';
        }>(
          'SELECT id,currency,billing_interval FROM plans WHERE id=$1 AND is_active=true FOR SHARE',
          [value.planId]
        );
        const selectedPlan = plan.rows[0];
        if (!selectedPlan) return json({ error: 'PLAN_NOT_FOUND' }, 404);
        if (selectedPlan.currency && !r.headers.get('idempotency-key'))
          return json({ error: 'IDEMPOTENCY_KEY_REQUIRED' }, 400);
        const now = (await c.query<{ at: Date }>('SELECT clock_timestamp() AS at')).rows[0]!.at;
        const start = value.startsAt ? new Date(value.startsAt) : now;
        const end = value.endsAt
          ? new Date(value.endsAt)
          : nextPeriod(start, selectedPlan.billing_interval);
        if (Number.isNaN(start.valueOf()) || Number.isNaN(end.valueOf()) || end <= start)
          return json({ error: 'INVALID_DATES' }, 400);
        // The tenant row lock serializes assignments, including the first one.
        const overlaps = await c.query(
          `SELECT id, starts_at, ends_at FROM subscriptions WHERE tenant_id=app_tenant_id()
           AND (status NOT IN ('cancelled','deleting') OR starts_at >= $1)
           AND (status <> 'cancelled' OR starts_at IS NULL OR updated_at >= starts_at)
           AND (starts_at IS NULL OR starts_at < $2) AND (ends_at IS NULL OR ends_at > $1)
           FOR UPDATE`,
          [start, end]
        );
        if (
          overlaps.rows.some(
            (row) =>
              start < now ||
              (row.starts_at && row.starts_at >= start) ||
              (row.starts_at && row.starts_at > now)
          )
        ) {
          return json({ error: 'SUBSCRIPTION_PERIOD_CONFLICT' }, 409);
        }
        if (overlaps.rows.length) {
          await c.query(
            'UPDATE subscriptions SET ends_at=$1,updated_at=clock_timestamp() WHERE tenant_id=app_tenant_id() AND id=ANY($2::uuid[])',
            [start, overlaps.rows.map((row) => row.id)]
          );
        }
        const result = await c.query(
          "INSERT INTO subscriptions (tenant_id,plan_id,status,billing_interval,starts_at,ends_at) VALUES (app_tenant_id(),$1,'active',$2,$3,$4) RETURNING id,status,billing_interval,starts_at,ends_at",
          [selectedPlan.id, selectedPlan.billing_interval, start.toISOString(), end.toISOString()]
        );
        await c.query(
          "INSERT INTO audit_logs (tenant_id,actor_user_id,action,target_type,target_id,metadata) VALUES (app_tenant_id(),$1,'subscription.assigned','subscription',$2,$3::jsonb)",
          [
            principal.userId,
            result.rows[0]!.id,
            JSON.stringify({
              planId: selectedPlan.id,
              startsAt: start,
              endsAt: end,
              shortened: overlaps.rows
            })
          ]
        );
        return json(
          {
            ...result.rows[0],
            status: start > now ? 'scheduled' : end <= now ? 'expired' : 'active'
          },
          201
        );
      }
    );
  }
  const adminInvoices = url.pathname.match(/^\/v1\/admin\/tenants\/([^/]+)\/invoices$/);
  const adminPayment = url.pathname.match(
    /^\/v1\/admin\/tenants\/([^/]+)\/invoices\/([^/]+)\/(payments|credits|issues)$/
  );
  if (adminInvoices && r.method === 'POST') {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('admin-billing', 20)) return json({ error: 'RATE_LIMITED' }, 429);
    const parsed = invoiceInput.safeParse(body);
    if (!parsed.success || !billingId.safeParse(adminInvoices[1]).success)
      return json({ error: 'INVALID_INPUT' }, 400);
    const value = parsed.data;
    const dueAt = value.dueAt ? new Date(value.dueAt) : null;
    if (value.currency && !r.headers.get('idempotency-key'))
      return json({ error: 'IDEMPOTENCY_KEY_REQUIRED' }, 400);
    return billingWrite(
      s.database,
      { tenantId: adminInvoices[1]!, userId: principal.userId },
      r,
      value,
      async (c) => {
        if (!(await c.query('SELECT id FROM tenants WHERE id=app_tenant_id()')).rows[0])
          return json({ error: 'SUBSCRIPTION_NOT_FOUND' }, 404);
        if (value.subscriptionId) {
          const subscription = await c.query(
            'SELECT s.id,t.currency FROM subscriptions s LEFT JOIN plan_terms t ON (t.plan_id,t.revision)=(s.plan_id,s.revision) WHERE s.id=$1 AND s.tenant_id=app_tenant_id()',
            [value.subscriptionId]
          );
          if (!subscription.rows[0]) return json({ error: 'SUBSCRIPTION_NOT_FOUND' }, 404);
          if (subscription.rows[0].currency && subscription.rows[0].currency !== value.currency)
            return json({ error: 'CURRENCY_MISMATCH' }, 409);
        }
        const items =
          value.items ??
          (value.currency
            ? [
                {
                  description: (value.notes || 'Manual invoice').slice(0, 250),
                  quantity: 1,
                  unitAmount: value.amountCents
                }
              ]
            : null);
        const result = await c.query(
          'INSERT INTO invoices (tenant_id,subscription_id,amount_cents,status,due_at,notes,currency,line_items) VALUES (app_tenant_id(),$1,$2,$5,$3,$4,$6,$7) RETURNING id,amount_cents,status,due_at,notes,created_at',
          [
            value.subscriptionId ?? null,
            value.amountCents,
            dueAt?.toISOString() ?? null,
            value.notes?.trim() || null,
            value.amountCents === 0 ? 'settled_zero' : 'open',
            value.currency ?? null,
            items ? JSON.stringify(items) : null
          ]
        );
        await c.query(
          "INSERT INTO audit_logs (tenant_id,actor_user_id,action,target_type,target_id) VALUES (app_tenant_id(),$1,'invoice.created','invoice',$2)",
          [principal.userId, result.rows[0]!.id]
        );
        if (value.amountCents === 0) {
          await c.query(
            "INSERT INTO audit_logs (tenant_id,actor_user_id,action,target_type,target_id) VALUES (app_tenant_id(),$1,'invoice.zero_balance_settled','invoice',$2)",
            [principal.userId, result.rows[0]!.id]
          );
        }
        return json(result.rows[0], 201);
      }
    );
  }
  if (adminPayment && r.method === 'POST') {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('admin-billing', 20)) return json({ error: 'RATE_LIMITED' }, 429);
    if (adminPayment[3] === 'issues') {
      const reason = (body as { reason?: unknown } | null)?.reason;
      if (
        !billingId.safeParse(adminPayment[1]).success ||
        !billingId.safeParse(adminPayment[2]).success ||
        !r.headers.get('idempotency-key') ||
        (reason !== 'bank_rejected' && reason !== 'not_received')
      )
        return json({ error: 'INVALID_INPUT' }, 400);
      return billingWrite(
        s.database,
        { tenantId: adminPayment[1]!, userId: principal.userId },
        r,
        { reason },
        (c) => recordIssue(c, principal.userId, adminPayment[2]!, reason)
      );
    }
    const parsed = paymentInput.safeParse(body);
    if (
      !parsed.success ||
      !billingId.safeParse(adminPayment[1]).success ||
      !billingId.safeParse(adminPayment[2]).success
    )
      return json({ error: 'INVALID_INPUT' }, 400);
    const value = parsed.data;
    return billingWrite(
      s.database,
      { tenantId: adminPayment[1]!, userId: principal.userId },
      r,
      value,
      (c) =>
        allocate(
          c,
          principal.userId,
          adminPayment[2]!,
          value.amountCents,
          value.reference,
          adminPayment[3] === 'credits',
          r.headers.get('idempotency-key')
        )
    );
  }
  const lifecycle = url.pathname.match(
    /^\/v1\/admin\/tenants\/([^/]+)\/subscriptions\/([^/]+)\/lifecycle$/
  );
  if (lifecycle && r.method === 'POST') {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('admin-billing', 20)) return json({ error: 'RATE_LIMITED' }, 429);
    const parsed = lifecycleInput.safeParse(body);
    if (
      !parsed.success ||
      !billingId.safeParse(lifecycle[1]).success ||
      !billingId.safeParse(lifecycle[2]).success ||
      !r.headers.get('idempotency-key')
    )
      return json({ error: 'INVALID_INPUT' }, 400);
    return billingWrite(
      s.database,
      { tenantId: lifecycle[1]!, userId: principal.userId },
      r,
      parsed.data,
      (c) => changeTerm(c, principal.userId, lifecycle[2]!, parsed.data)
    );
  }
  if (r.method === 'GET' && ['/v1/admin/tenants', '/v1/admin/audit'].includes(url.pathname)) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    return url.pathname === '/v1/admin/tenants'
      ? listTenants(s.database, url.searchParams)
      : listAudit(s.database, token!, url.searchParams);
  }
  const tenantDetail = url.pathname.match(/^\/v1\/admin\/tenants\/([^/]+)$/);
  if (tenantDetail) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    if (!principal.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    if (!uuidPattern.test(tenantDetail[1]!)) return json({ error: 'NOT_FOUND' }, 404);
  }
  if (r.method === 'PATCH' && tenantDetail?.[1]) {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r) || (await limited('admin-tenant', 20)))
      return json({ error: 'CSRF_INVALID' }, 403);
    const status = (body as { status?: string } | null)?.status;
    if (status !== 'active' && status !== 'suspended')
      return json({ error: 'INVALID_STATUS' }, 400);
    const updated = await s.database.withTenantScope(
      { tenantId: tenantDetail[1], userId: principal.userId },
      async (c) => {
        const changed = await c.query<{ id: string; status: string }>(
          'UPDATE tenants SET status=$1,updated_at=now() WHERE id=app_tenant_id() RETURNING id,status',
          [status]
        );
        if (!changed.rows[0]) return null;
        await c.query(
          "INSERT INTO audit_logs (tenant_id,actor_user_id,action,target_type,target_id,metadata) VALUES (app_tenant_id(),$1,$2,'tenant',$3,$4::jsonb)",
          [
            principal.userId,
            status === 'suspended' ? 'tenant.suspended' : 'tenant.activated',
            tenantDetail[1],
            JSON.stringify({ status })
          ]
        );
        return changed.rows[0];
      }
    );
    return updated ? json(updated) : json({ error: 'NOT_FOUND' }, 404);
  }
  if (r.method === 'GET' && tenantDetail?.[1]) {
    if (!principal?.isSuperAdmin) return json({ error: 'FORBIDDEN' }, 403);
    const tenant = await s.database.query<{
      id: string;
      name: string;
      slug: string;
      status: string;
    }>('SELECT id, name, slug, status FROM tenants WHERE id = $1', [tenantDetail[1]]);
    if (!tenant.rows[0]) return json({ error: 'NOT_FOUND' }, 404);
    const details = await s.database.withTenantScope(
      { tenantId: tenantDetail[1], userId: principal.userId },
      async (c) => {
        const members = await c.query<{
          user_id: string;
          email: string;
          role: string;
          status: string;
        }>(
          'SELECT m.user_id, u.email, m.role, m.status FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=app_tenant_id() ORDER BY u.email'
        );
        return { members: members.rows, usage: await tenantUsage(c) };
      }
    );
    return json({ ...tenant.rows[0], ...details });
  }
  const download = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/billing\/(invoices|receipts)\/([^/]+)$/
  );
  if (download && r.method === 'GET') {
    const [, tenant, kind, id] = download;
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    if (!billingId.safeParse(tenant).success || !billingId.safeParse(id).success)
      return json({ error: 'INVALID_INPUT' }, 400);
    if (!principal.isSuperAdmin && !principal.memberships.has(tenant!))
      return json({ error: 'FORBIDDEN' }, 403);
    const record = await s.database.withTenantScope(
      { tenantId: tenant!, userId: principal.userId },
      async (c) => {
        const details =
          kind === 'invoices'
            ? await c.query(
                'SELECT id,subscription_id,amount_cents AS amount_minor,currency,line_items,status,due_at,paid_cents AS paid_minor,credit_cents AS credited_minor,outstanding_cents AS outstanding_minor,created_at FROM billing_balances WHERE tenant_id=app_tenant_id() AND id=$1',
                [id]
              )
            : await c.query(
                'SELECT p.id,p.invoice_id,p.amount_cents AS received_minor,i.currency,p.created_at FROM payment_records p JOIN invoices i ON (i.tenant_id,i.id)=(p.tenant_id,p.invoice_id) WHERE p.tenant_id=app_tenant_id() AND p.id=$1',
                [id]
              );
        return details.rows[0];
      }
    );
    return record
      ? new Response(JSON.stringify(record, null, 2), {
          headers: {
            'content-type': 'application/json',
            'cache-control': 'private, no-store',
            'content-disposition': `attachment; filename="${kind}-${id}.json"`
          }
        })
      : json({ error: 'NOT_FOUND' }, 404);
  }
  const billing = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/billing$/);
  if (billing && r.method === 'GET') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = billing[1]!;
    if (!principal.isSuperAdmin && !principal.memberships.has(tenantId))
      return json({ error: 'FORBIDDEN' }, 403);
    const page = Number(url.searchParams.get('page') ?? 1);
    if (
      !billingId.safeParse(tenantId).success ||
      !Number.isInteger(page) ||
      page < 1 ||
      page > 100000
    )
      return json({ error: 'INVALID_INPUT' }, 400);
    const offset = (page - 1) * 50;
    return json(
      await s.database.withTenantScope({ tenantId, userId: principal.userId }, async (c) => {
        const { subscription } = await getEntitlement(c);
        const invoices = await c.query(
          `SELECT id,amount_cents,status,due_at,paid_at,notes,created_at,currency,line_items,paid_cents,credit_cents,outstanding_cents,(status='open' AND due_at<now()) AS overdue FROM billing_balances WHERE tenant_id=app_tenant_id() ORDER BY created_at DESC,id LIMIT 51 OFFSET $1`,
          [offset]
        );
        const payments = await c.query(
          'SELECT p.id,p.invoice_id,p.amount_cents,i.currency,p.created_at FROM payment_records p JOIN invoices i ON (i.tenant_id,i.id)=(p.tenant_id,p.invoice_id) WHERE p.tenant_id=app_tenant_id() ORDER BY p.created_at DESC,p.id LIMIT 51 OFFSET $1',
          [offset]
        );
        const upcoming = await c.query(
          "SELECT s.id,s.starts_at,p.name,p.currency,p.amount_cents FROM subscriptions s JOIN plan_terms p ON (p.plan_id,p.revision)=(s.plan_id,s.revision) WHERE s.tenant_id=app_tenant_id() AND s.starts_at>now() AND s.status IN ('active','past_due') ORDER BY s.starts_at LIMIT 1"
        );
        const notices = await c.query(
          `SELECT n.kind,n.target_id,n.created_at FROM billing_notices n WHERE n.tenant_id=app_tenant_id() AND
          ((n.kind='invoice_overdue' AND EXISTS(SELECT FROM invoices i WHERE i.tenant_id=n.tenant_id AND i.id=n.target_id AND i.status='open')) OR
           (n.kind='renewal_due' AND EXISTS(SELECT FROM subscriptions s WHERE s.tenant_id=n.tenant_id AND s.id=n.target_id AND s.ends_at>now() AND s.renew_manually_billed AND NOT s.cancel_at_end)))
          ORDER BY n.created_at DESC,n.kind,n.target_id LIMIT 50`
        );
        const checkouts =
          principal.memberships.get(tenantId) === 'client_owner'
            ? (
                await c.query(
                  'SELECT b.id,b.state,b.created_at,b.invoice_id,t.name,t.currency,t.amount_cents FROM billing_checkouts b JOIN plan_terms t ON (b.plan_id,b.revision)=(t.plan_id,t.revision) WHERE b.tenant_id=app_tenant_id() ORDER BY b.created_at DESC,b.id LIMIT 51 OFFSET $1',
                  [offset]
                )
              ).rows
            : [];
        return {
          subscription,
          checkoutEnabled:
            !!gateway &&
            principal.memberships.get(tenantId) === 'client_owner' &&
            !upcoming.rows.length &&
            (!subscription || ['cancelled', 'expired'].includes(subscription.status)),
          checkouts: checkouts.slice(0, 50),
          invoices: invoices.rows.slice(0, 50),
          hasNext: invoices.rows.length > 50 || payments.rows.length > 50 || checkouts.length > 50,
          payments: payments.rows.slice(0, 50),
          upcoming: upcoming.rows[0] ?? null,
          notices: notices.rows
        };
      })
    );
  }
  const activity = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/workspace-activity$/);
  if (activity && r.method === 'GET') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = activity[1]!;
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    const page = url.searchParams.get('page') ?? '1';
    if (!/^[1-9]\d{0,4}$/.test(page)) return json({ error: 'INVALID_PAGE' }, 400);
    if (await limited('workspace-activity:' + principal.userId, 60))
      return json({ error: 'RATE_LIMITED' }, 429);
    return json(
      await s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
        workspaceActivity(c, Number(page))
      ),
      200,
      { 'cache-control': 'private, no-store' }
    );
  }
  const entry = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/workspace-entry$/);
  if (entry && r.method === 'POST') {
    if (!principal || !token) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = entry[1]!;
    if (!principal.memberships.has(tenantId)) return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('entry:' + principal.userId, 60)) return json({ error: 'RATE_LIMITED' }, 429);
    await s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
      c.query(
        'INSERT INTO workspace_entries(tenant_id,visit_digest) VALUES(app_tenant_id(),$1) ON CONFLICT DO NOTHING',
        [hashToken('entry:' + tenantId + ':' + token)]
      )
    );
    return json({ recorded: true }, 200, { 'cache-control': 'private, no-store' });
  }
  const healthSummary = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/health-summary$/);
  if (healthSummary && r.method === 'GET') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = healthSummary[1]!;
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (await limited('customer-health:' + principal.userId, 30))
      return json({ error: 'RATE_LIMITED' }, 429);
    return json(
      await s.database.withTenantScope({ tenantId, userId: principal.userId }, async (c) => {
        const health = await customerHealth(c);
        return {
          ...health,
          observations: await ownerObservations(c, health.asOf),
          capacity: await capacitySummary(c)
        };
      }),
      200,
      { 'cache-control': 'private, no-store' }
    );
  }
  const referral = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/referrals\/(summary|issue|claim)$/);
  if (referral) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = referral[1]!;
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method !== 'GET' && !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('referrals:' + principal.userId, 20))
      return json({ error: 'RATE_LIMITED' }, 429);
    return s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
      referrals(c, referral[2]!, r.method, body)
    );
  }
  const profile = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/customer-profile$/);
  if (profile && ['GET', 'PATCH'].includes(r.method)) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = profile[1]!;
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method === 'PATCH' && !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('profile:' + principal.userId, 30))
      return json({ error: 'RATE_LIMITED' }, 429);
    return s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
      customerProfile(c, r.method, body)
    );
  }
  const hooks = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/webhooks(?:\/(subscribe|rotate|disable|enable|replay))?$/
  );
  if (hooks) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = hooks[1]!,
      op = hooks[2] ?? 'list';
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method !== (op === 'list' ? 'GET' : 'POST'))
      return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (op !== 'list' && !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('webhooks:' + op + ':' + tenantId, 40))
      return json({ error: 'RATE_LIMITED' }, 429);
    return s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
      eventSettings(c, op, body)
    );
  }
  const automation = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/workflows(?:\/(save|access|run|manage|batch))?$/
  );
  if (automation) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = automation[1]!,
      op = automation[2] ?? 'list';
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method !== (op === 'list' ? 'GET' : 'POST'))
      return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (op !== 'list' && !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('workflows:' + op + ':' + tenantId, 40))
      return json({ error: 'RATE_LIMITED' }, 429);
    return workflows(s.database, { tenantId, userId: principal.userId }, op, body);
  }
  const demos = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/demos(?:\/(create|manage|offer))?$/);
  if (demos) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = demos[1]!,
      op = demos[2] ?? 'list';
    if (
      !uuidPattern.test(tenantId) ||
      (!principal.isSuperAdmin && principal.memberships.get(tenantId) !== 'client_owner')
    )
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method !== (op === 'list' ? 'GET' : 'POST'))
      return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (op !== 'list' && !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('demo:' + op + ':' + tenantId, op === 'create' ? 5 : 60))
      return json({ error: 'RATE_LIMITED' }, 429);
    try {
      return await handleDemos(s.database, { tenantId, userId: principal.userId }, op, body, (c) =>
        enforcePlanLimits(c, [['chatbots', 1]])
      );
    } catch (error) {
      if (error instanceof PlanLimitError)
        return json({ error: 'PLAN_LIMIT_EXCEEDED', resource: error.resource }, 429);
      throw error;
    }
  }
  const revisions = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/chatbots\/([^/]+)\/revisions(?:\/(draft))?$/
  );
  if (revisions && (r.method === 'GET' || r.method === 'POST')) {
    const tenantId = revisions[1]!,
      id = revisions[2]!;
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (!uuidPattern.test(id)) return json({ error: 'INVALID_CHATBOT' }, 400);
    if (r.method === 'POST' && !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('agent-revisions:' + principal.userId, 60))
      return json({ error: 'RATE_LIMITED' }, 429);
    return s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
      agentRevisions(
        c,
        id,
        r.method,
        body,
        url.searchParams.get('before'),
        revisions[3] === 'draft' ? 'draft' : 'published'
      )
    );
  }
  const diagnostics = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/chatbots\/([^/]+)\/diagnostics$/
  );
  if (diagnostics && r.method === 'GET') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = diagnostics[1]!,
      bot = diagnostics[2]!;
    if (!principal.memberships.has(tenantId)) return json({ error: 'FORBIDDEN' }, 403);
    if (!uuidPattern.test(bot)) return json({ error: 'INVALID_CHATBOT' }, 400);
    if (await limited('diagnostics:' + principal.userId, 30))
      return json({ error: 'RATE_LIMITED' }, 429);
    const data = await s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
      chatbotDiagnostics(c, bot)
    );
    return data
      ? json(data, 200, { 'cache-control': 'private, no-store' })
      : json({ error: 'NOT_FOUND' }, 404);
  }
  const compare = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/plan-comparison$/);
  if (compare && r.method === 'GET') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = compare[1]!;
    if (!uuidPattern.test(tenantId) || !principal.memberships.has(tenantId))
      return json({ error: 'FORBIDDEN' }, 403);
    if (await limited('plan-comparison:' + principal.userId, 30))
      return json({ error: 'RATE_LIMITED' }, 429);
    return s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
      comparePlans(c, url.searchParams)
    );
  }
  const phoneCheck = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/phone-verification\/(request|confirm)$/
  );
  if (phoneCheck && r.method === 'POST') {
    if (!principal || !token) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = phoneCheck[1]!,
      op = phoneCheck[2]!;
    if (principal.memberships.get(tenantId) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (!s.mobile) return json({ error: 'SMS_UNAVAILABLE' }, 503);
    if (
      !(await s.limiter.allow('phone:' + op + ':' + principal.userId, op === 'request' ? 3 : 10)) ||
      !(await s.limiter.allow('phone:' + op + ':' + tenantId, op === 'request' ? 4 : 15))
    )
      return json({ error: 'RATE_LIMITED' }, 429);
    return verifyPhone(
      s.database,
      { tenantId, userId: principal.userId },
      s.mobile,
      hashToken(token),
      op,
      body
    );
  }
  const emailCheck = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/email-verification\/(request|confirm)$/
  );
  if (emailCheck && r.method === 'POST') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = emailCheck[1]!;
    if (!uuidPattern.test(tenantId) || !principal.memberships.has(tenantId))
      return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    const op = emailCheck[2]!;
    if (
      !(await s.limiter.allow(
        'email-verification:' + op + ':' + principal.userId,
        op === 'request' ? 3 : 12
      ))
    )
      return json({ error: 'RATE_LIMITED' }, 429);
    const origin = s.config?.APP_BASE_URL;
    if (!origin) return json({ error: 'MAIL_UNAVAILABLE' }, 503);
    return verifyWorkspaceEmail(
      s.database,
      { tenantId, userId: principal.userId },
      s.mail,
      origin,
      op,
      body,
      hashToken(token!)
    );
  }
  const access = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/support-access\/(agents|grants|grant|revoke-grant|revoke-agent|rotate-agent)$/
  );
  if (access) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenant = access[1]!;
    if (!uuidPattern.test(tenant)) return json({ error: 'INVALID_TENANT' }, 400);
    if (!principal.isSuperAdmin && principal.memberships.get(tenant) !== 'client_owner')
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method !== 'GET' && !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('support.access:' + principal.userId, 30))
      return json({ error: 'RATE_LIMITED' }, 429);
    return s.database.withTenantScope({ tenantId: tenant, userId: principal.userId }, async (c) => {
      if (!(await c.query('SELECT 1 FROM tenants WHERE id=app_tenant_id()')).rows.length)
        return json({ error: 'NOT_FOUND' }, 404);
      return manageAgentAccess(
        c,
        principal,
        tenant,
        access[2]!,
        r.method,
        body,
        url.searchParams.get('page') ?? '1'
      );
    });
  }
  const support = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/support-tickets(?:\/([^/]+)(?:\/(triage|feedback|guide))?)?$/
  );
  if (support?.[1]) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = support[1];
    if (!uuidPattern.test(tenantId)) return json({ error: 'INVALID_TENANT' }, 400);
    if (!principal.isSuperAdmin && !principal.memberships.has(tenantId))
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method !== 'GET' && !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('support:' + principal.userId, r.method === 'GET' ? 100 : 20))
      return json({ error: 'RATE_LIMITED' }, 429);
    return s.database.withTenantScope({ tenantId, userId: principal.userId }, async (c) => {
      if (!(await c.query('SELECT 1 FROM tenants WHERE id=app_tenant_id()')).rows.length)
        return json({ error: 'NOT_FOUND' }, 404);
      if (support[3]) {
        if (r.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
        if (!uuidPattern.test(support[2]!)) return json({ error: 'INVALID_TICKET' }, 400);
        return ticketAction(c, principal.isSuperAdmin, support[2]!, support[3], body);
      }
      return handleSupport(
        c,
        principal.userId,
        principal.isSuperAdmin,
        r.method,
        support[2],
        url.searchParams,
        body
      );
    });
  }
  const workspace = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/workspace$/);
  if (r.method === 'GET' && workspace?.[1]) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    if (!principal.isSuperAdmin && !principal.memberships.has(workspace[1]))
      return json({ error: 'FORBIDDEN' }, 403);
    if (!uuidPattern.test(workspace[1])) return json({ error: 'INVALID_TENANT' }, 400);
    const value = await s.database.withTenantScope(
      { tenantId: workspace[1], userId: principal.userId },
      async (c) => {
        const workspaceId = workspace[1]!;
        const summary = await workspaceSummary(c);
        if (!summary) return null;
        const verification = await c.query(
          'SELECT v.verified_at FROM workspace_email_verification v JOIN users u ON u.id=v.user_id AND u.email=v.email WHERE v.tenant_id=app_tenant_id() AND v.user_id=app_user_id()'
        );
        const contact =
          principal.memberships.get(workspaceId) === 'client_owner'
            ? (
                await c.query(
                  'SELECT p.revision,v.verified_at FROM customer_profiles p LEFT JOIN workspace_phone_verification v ON v.tenant_id=p.tenant_id AND v.user_id=app_user_id() AND v.profile_revision=p.revision WHERE p.tenant_id=app_tenant_id() AND p.contact_phone IS NOT NULL'
                )
              ).rows[0]
            : null;
        return {
          ...summary,
          ...(principal.memberships.get(workspaceId) === 'client_owner'
            ? {
                milestones: (
                  await c.query(
                    'SELECT step,observed_at AS at FROM workspace_milestones WHERE tenant_id=app_tenant_id() ORDER BY observed_at,step'
                  )
                ).rows
              }
            : {}),
          emailVerifiedAt: verification.rows[0]?.verified_at ?? null,
          ...(contact
            ? {
                mobile: {
                  available: !!s.mobile,
                  revision: contact.revision,
                  verifiedAt: contact.verified_at
                }
              }
            : {})
        };
      }
    );
    return value ? json(value) : json({ error: 'NOT_FOUND' }, 404);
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
  const leads = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/leads$/);
  const lead = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/leads\/([^/]+)$/);
  const handoffs = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/handoffs$/);
  const handoff = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/handoffs\/([^/]+)$/);
  if (leads || lead || handoffs || handoff) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = leads?.[1] ?? lead?.[1] ?? handoffs?.[1] ?? handoff?.[1];
    if (!tenantId || (!principal.isSuperAdmin && !principal.memberships.has(tenantId)))
      return json({ error: 'FORBIDDEN' }, 403);
    const access = { tenantId, userId: principal.userId };

    if ((leads || lead) && !uuidPattern.test(tenantId))
      return json({ error: 'INVALID_INPUT' }, 400);
    if (r.method === 'GET' && leads) {
      if (await limited('lead-list:' + principal.userId, 100))
        return json({ error: 'RATE_LIMITED' }, 429);
      return s.database.withTenantScope(access, (c) => listLeads(c, url.searchParams));
    }
    if (r.method === 'GET' && handoffs)
      return json(
        await s.database.withTenantScope(access, (c) =>
          c
            .query(
              'SELECT h.id,h.conversation_id,h.assigned_to,h.status,h.internal_notes,h.resolved_at,h.created_at FROM handoff_requests h ORDER BY h.created_at DESC LIMIT 100'
            )
            .then((x) => x.rows)
        )
      );
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('lead-handoff', 30)) return json({ error: 'RATE_LIMITED' }, 429);
    const value = body as {
      status?: string;
      notes?: string;
      assignedTo?: string | null;
      conversationId?: string;
    };

    if (r.method === 'PATCH' && lead) {
      if (lead[2] === 'scoring') {
        if (principal.memberships.get(tenantId) !== 'client_owner')
          return json({ error: 'FORBIDDEN' }, 403);
        return s.database.withTenantScope(access, (c) => saveScoring(c, body));
      }
      const id = lead[2]!;
      if (!uuidPattern.test(id)) return json({ error: 'INVALID_INPUT' }, 400);
      return s.database.withTenantScope(access, (c) => editLead(c, id, body));
    }
    if (r.method === 'POST' && handoffs) {
      if (!value.conversationId) return json({ error: 'INVALID_INPUT' }, 400);
      const result = await s.database.withTenantScope(access, async (c) => {
        const conversation = await c.query(
          'SELECT id FROM conversations WHERE id=$1 AND tenant_id=app_tenant_id()',
          [value.conversationId]
        );
        if (!conversation.rows[0]) return null;
        return c.query(
          'INSERT INTO handoff_requests (tenant_id,conversation_id,internal_notes) VALUES (app_tenant_id(),$1,$2) ON CONFLICT (conversation_id) DO NOTHING RETURNING id,conversation_id,status,internal_notes,created_at',
          [value.conversationId, value.notes?.slice(0, 4000) ?? '']
        );
      });
      return result?.rows[0]
        ? json(result.rows[0], 201)
        : json({ error: 'HANDOFF_EXISTS_OR_CONVERSATION_NOT_FOUND' }, 409);
    }
    if (r.method === 'PATCH' && handoff) {
      if (!['open', 'assigned', 'resolved', 'closed'].includes(value.status ?? ''))
        return json({ error: 'INVALID_INPUT' }, 400);
      const result = await s.database.withTenantScope(access, (c) =>
        c.query(
          "UPDATE handoff_requests SET status=$1::handoff_status,assigned_to=$2,internal_notes=COALESCE($3,internal_notes),resolved_at=CASE WHEN $1::handoff_status IN ('resolved','closed') THEN COALESCE(resolved_at,now()) ELSE NULL END,updated_at=now() WHERE id=$4 AND tenant_id=app_tenant_id() AND ($2::uuid IS NULL OR EXISTS(SELECT 1 FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=app_tenant_id() AND m.user_id=$2 AND m.status='active' AND u.status='active')) RETURNING id,status,assigned_to,internal_notes,resolved_at",
          [value.status, value.assignedTo ?? null, value.notes?.slice(0, 4000) ?? null, handoff[2]]
        )
      );
      return result.rows[0] ? json(result.rows[0]) : json({ error: 'NOT_FOUND' }, 404);
    }
  }
  const conversations = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/conversations$/);
  const conversation = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/conversations\/([^/]+)$/);
  if (conversations || conversation) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = conversations?.[1] ?? conversation?.[1];
    if (!tenantId || (!principal.isSuperAdmin && !principal.memberships.has(tenantId)))
      return json({ error: 'FORBIDDEN' }, 403);
    if (r.method !== 'GET') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    const access = { tenantId, userId: principal.userId };
    if (conversation) {
      const result = await s.database.withTenantScope(access, async (c) => {
        const header = await c.query<{
          id: string;
          chatbot_id: string;
          chatbot_name: string;
          created_at: string;
        }>(
          'SELECT c.id,c.chatbot_id,b.name AS chatbot_name,c.created_at FROM conversations c JOIN chatbots b ON b.id=c.chatbot_id WHERE c.id=$1 AND c.tenant_id=app_tenant_id()',
          [conversation[2]]
        );
        if (!header.rows[0]) return null;
        const messages = await c.query<{
          id: string;
          role: string;
          content: string;
          created_at: string;
        }>(
          'SELECT id,role,content,created_at FROM messages WHERE conversation_id=$1 AND tenant_id=app_tenant_id() ORDER BY created_at ASC,id ASC',
          [conversation[2]]
        );
        return { ...header.rows[0], messages: messages.rows };
      });
      return result ? json(result) : json({ error: 'NOT_FOUND' }, 404);
    }
    const query = url.searchParams.get('q')?.trim() ?? '';
    const requestedLimit = Number(url.searchParams.get('limit') ?? '25');
    const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 25;
    const rows = await s.database.withTenantScope(access, (c) =>
      c
        .query<{
          id: string;
          chatbot_id: string;
          chatbot_name: string;
          created_at: string;
          message_count: string;
          last_message_at: string | null;
        }>(
          `SELECT c.id,c.chatbot_id,b.name AS chatbot_name,c.created_at,count(m.id)::text AS message_count,max(m.created_at) AS last_message_at
           FROM conversations c JOIN chatbots b ON b.id=c.chatbot_id
           LEFT JOIN messages m ON m.conversation_id=c.id AND m.tenant_id=app_tenant_id()
           WHERE c.tenant_id=app_tenant_id() AND ($1='' OR EXISTS (SELECT 1 FROM messages search_message WHERE search_message.conversation_id=c.id AND search_message.tenant_id=app_tenant_id() AND search_message.content ILIKE '%' || $1 || '%'))
           GROUP BY c.id,b.name ORDER BY max(m.created_at) DESC NULLS LAST,c.created_at DESC LIMIT $2`,
          [query, limit]
        )
        .then((result) => result.rows)
    );
    return json(rows);
  }
  const sources = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/knowledge-sources$/);
  const sourceItem = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/knowledge-sources\/([^/]+)$/);
  if (sources || sourceItem) {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = sources?.[1] ?? sourceItem?.[1];
    if (!tenantId || (!principal.isSuperAdmin && !principal.memberships.has(tenantId)))
      return json({ error: 'FORBIDDEN' }, 403);
    const access = { tenantId, userId: principal.userId };
    if (r.method === 'GET' && sources)
      return json(
        await s.database.withTenantScope(access, (c) =>
          c
            .query(
              'SELECT ks.id,ks.name,ks.chatbot_id,ks.created_at,count(d.id)::text AS document_count FROM knowledge_sources ks LEFT JOIN documents d ON d.knowledge_source_id=ks.id AND d.deleted_at IS NULL WHERE ks.tenant_id=app_tenant_id() GROUP BY ks.id ORDER BY ks.created_at DESC'
            )
            .then((x) => x.rows)
        )
      );
    if (!csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
    if (await limited('knowledge-source', 20)) return json({ error: 'RATE_LIMITED' }, 429);
    const value = (body ?? {}) as { name?: unknown; chatbotId?: unknown };
    if (sourceItem && !uuidPattern.test(sourceItem[2]!))
      return json({ error: 'INVALID_INPUT' }, 400);
    if (
      value.chatbotId != null &&
      (typeof value.chatbotId !== 'string' || !uuidPattern.test(value.chatbotId))
    )
      return json({ error: 'INVALID_INPUT' }, 400);
    if (r.method === 'POST' && sources) {
      if (
        typeof value.name !== 'string' ||
        !value.name.trim() ||
        value.name.length > 160 ||
        value.name.includes('\0')
      )
        return json({ error: 'INVALID_INPUT' }, 400);
      const name = value.name.trim();
      const created = await s.database.withTenantScope(access, (c) =>
        c.query(
          'INSERT INTO knowledge_sources (tenant_id,chatbot_id,name) SELECT app_tenant_id(),$1,$2 WHERE $1::uuid IS NULL OR EXISTS(SELECT 1 FROM chatbots WHERE tenant_id=app_tenant_id() AND id=$1) RETURNING id,name,chatbot_id,created_at',
          [value.chatbotId ?? null, name]
        )
      );
      return created.rows[0] ? json(created.rows[0], 201) : json({ error: 'NOT_FOUND' }, 404);
    }
    if (r.method === 'PATCH' && sourceItem) {
      if (
        typeof value.name !== 'string' ||
        !value.name.trim() ||
        value.name.length > 160 ||
        value.name.includes('\0')
      )
        return json({ error: 'INVALID_INPUT' }, 400);
      const name = value.name.trim();
      const updated = await s.database.withTenantScope(access, (c) =>
        c.query(
          'UPDATE knowledge_sources SET name=$1,chatbot_id=CASE WHEN $4 THEN $2::uuid ELSE chatbot_id END WHERE id=$3 AND tenant_id=app_tenant_id() AND ($2::uuid IS NULL OR EXISTS(SELECT 1 FROM chatbots WHERE tenant_id=app_tenant_id() AND id=$2)) RETURNING id,name,chatbot_id,created_at',
          [name, value.chatbotId ?? null, sourceItem[2], value.chatbotId !== undefined]
        )
      );
      return updated.rows[0] ? json(updated.rows[0]) : json({ error: 'NOT_FOUND' }, 404);
    }
    if (r.method === 'DELETE' && sourceItem) {
      const removed = await s.database.withTenantScope(access, (c) =>
        c.query(
          'DELETE FROM knowledge_sources WHERE id=$1 AND tenant_id=app_tenant_id() RETURNING id',
          [sourceItem[2]]
        )
      );
      return removed.rows.length ? json({ ok: true }, 204) : json({ error: 'NOT_FOUND' }, 404);
    }
  }
  const processDocument = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/documents\/([^/]+)\/process$/
  );
  const retryDocument = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/documents\/([^/]+)\/retry$/);
  const reindexDocument = url.pathname.match(
    /^\/v1\/tenants\/([^/]+)\/documents\/([^/]+)\/reindex$/
  );
  const deleteDocument = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/documents\/([^/]+)$/);
  if ((processDocument || retryDocument || reindexDocument) && r.method === 'POST') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const match = processDocument ?? retryDocument ?? reindexDocument;
    const tenantId = match![1]!;
    if (!principal.isSuperAdmin && !principal.memberships.has(tenantId))
      return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r) || (await limited('process', 10))) return json({ error: 'CSRF_INVALID' }, 403);
    if (!s.documentQueue) return json({ error: 'WORKER_UNCONFIGURED' }, 503);
    try {
      const documentId = match![2]!;
      const eligible = await s.database.withTenantScope(
        { tenantId, userId: principal.userId },
        async (c) => {
          const lock = await c.query<{ owned: boolean }>(
            'SELECT pg_try_advisory_xact_lock(' + documentLockKey + ') AS owned',
            [tenantId, documentId]
          );
          if (!lock.rows[0]?.owned) return false;
          const row = await c.query<{ id: string; status: string; error_code: string | null }>(
            'SELECT id,status,error_code FROM documents WHERE id=$1 AND tenant_id=app_tenant_id() AND deleted_at IS NULL FOR UPDATE',
            [documentId]
          );
          if (
            !row.rows[0] ||
            ['UPLOAD_INCOMPLETE', 'DELETE_FAILED'].includes(row.rows[0].error_code ?? '') ||
            ['deleting', 'deleted'].includes(row.rows[0].status)
          )
            return false;
          if (retryDocument && row.rows[0].status !== 'failed') return false;
          await c.query(
            "UPDATE documents SET status='queued',progress=0,error_code=NULL,error_message=NULL,updated_at=now() WHERE id=$1",
            [documentId]
          );
          return true;
        }
      );
      if (!eligible) return json({ error: 'DOCUMENT_NOT_READY' }, 409);
      const job = await s.documentQueue.enqueue({
        tenantId,
        userId: principal.userId,
        documentId,
        // A previous indexed delivery may still be awaiting its Redis acknowledgement.
        schedulingId: crypto.randomUUID()
      });
      return json({ id: documentId, jobId: job.id, status: 'queued' }, 202);
    } catch {
      return json({ error: 'PROCESSING_QUEUE_FAILED' }, 422);
    }
  }
  if (deleteDocument && r.method === 'DELETE') {
    if (!principal) return json({ error: 'UNAUTHORIZED' }, 401);
    const tenantId = deleteDocument[1]!;
    if (!principal.isSuperAdmin && !principal.memberships.has(tenantId))
      return json({ error: 'FORBIDDEN' }, 403);
    if (!csrf(r) || (await limited('document-delete', 10)))
      return json({ error: 'CSRF_INVALID' }, 403);
    if (!s.storage) return json({ error: 'STORAGE_UNCONFIGURED' }, 503);
    const document = await s.database.withTenantScope(
      { tenantId, userId: principal.userId },
      async (c) => {
        const lock = await c.query<{ owned: boolean }>(
          'SELECT pg_try_advisory_xact_lock(' + documentLockKey + ') AS owned',
          [tenantId, deleteDocument[2]]
        );
        if (!lock.rows[0]?.owned) return 'busy' as const;
        const result = await c.query<{ id: string; storage_key: string }>(
          'SELECT id,storage_key FROM documents WHERE id=$1 AND tenant_id=app_tenant_id() AND deleted_at IS NULL FOR UPDATE',
          [deleteDocument[2]]
        );
        const row = result.rows[0];
        if (!row) return null;
        await c.query("UPDATE documents SET status='deleting',updated_at=now() WHERE id=$1", [
          row.id
        ]);
        return row;
      }
    );
    if (document === 'busy') return json({ error: 'DOCUMENT_NOT_READY' }, 409);
    if (!document) return json({ error: 'NOT_FOUND' }, 404);
    try {
      if (document.storage_key !== s.storage.keyFor(tenantId, document.id))
        throw new Error('Document storage key does not match its owner');
      await s.storage.remove(document.storage_key);
      await s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
        c.query('DELETE FROM documents WHERE id=$1 AND tenant_id=app_tenant_id()', [document.id])
      );
      return json({ ok: true }, 204);
    } catch {
      await s.database.withTenantScope({ tenantId, userId: principal.userId }, (c) =>
        c.query(
          "UPDATE documents SET status='failed',error_code='DELETE_FAILED',error_message='Private storage cleanup failed' WHERE id=$1",
          [document.id]
        )
      );
      return json({ error: 'DELETE_FAILED' }, 422);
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
        if (!uploadedFile(file)) return json({ error: 'INVALID_UPLOAD' }, 400);
        validateDocument({ name: file.name, contentType: file.type, size: file.size });
        const chatbotId = form.get('chatbotId');
        const replacesDocumentId = form.get('replacesDocumentId');
        const storage = s.storage;
        const id = crypto.randomUUID();
        const key = storage.keyFor(tenantId, id);
        const stored = await s.database.withDocumentLock(
          { tenantId, userId: principal.userId },
          id,
          async (transaction) => {
            await transaction(async (c) => {
              await enforcePlanLimits(c, [
                ['documents', 1],
                ['storageBytes', file.size]
              ]);
              const botId = typeof chatbotId === 'string' && chatbotId ? chatbotId : null;
              if (botId) {
                const bot = await c.query(
                  'SELECT id FROM chatbots WHERE id=$1 AND tenant_id=app_tenant_id()',
                  [botId]
                );
                if (!bot.rows[0]) throw new Error('Unknown chatbot');
              }
              const replacement =
                typeof replacesDocumentId === 'string' && replacesDocumentId
                  ? replacesDocumentId
                  : null;
              if (replacement) {
                const prior = await c.query(
                  'SELECT id FROM documents WHERE id=$1 AND tenant_id=app_tenant_id() AND deleted_at IS NULL',
                  [replacement]
                );
                if (!prior.rows[0]) throw new Error('Unknown replacement document');
              }
              const source = await c.query<{ id: string }>(
                'INSERT INTO knowledge_sources (tenant_id,chatbot_id,name) VALUES (app_tenant_id(),$1,$2) RETURNING id',
                [botId, file.name]
              );
              await c.query(
                "INSERT INTO documents (id,tenant_id,knowledge_source_id,replaces_document_id,storage_key,filename,mime_type,byte_size,status,progress,error_code,error_message) VALUES ($1,app_tenant_id(),$2,$3,$4,$5,$6,$7,'queued',0,'UPLOAD_INCOMPLETE','Upload not confirmed; remove and upload again.')",
                [id, source.rows[0]!.id, replacement, key, file.name, file.type, file.size]
              );
            });
            try {
              await storage.put({
                tenantId,
                documentId: id,
                contentType: file.type,
                bytes: new Uint8Array(await file.arrayBuffer())
              });
            } catch {
              // A timed-out PUT may already exist. Keep its exact key for idempotent deletion.
              await transaction((c) =>
                c.query(
                  "UPDATE documents SET status='failed',error_code='UPLOAD_INCOMPLETE',updated_at=now() WHERE id=$1 AND tenant_id=app_tenant_id()",
                  [id]
                )
              );
              return false;
            }
            await transaction((c) =>
              c.query(
                'UPDATE documents SET error_code=NULL,error_message=NULL,updated_at=now() WHERE id=$1 AND tenant_id=app_tenant_id()',
                [id]
              )
            );
            return true;
          }
        );
        if (!stored) return json({ id, error: 'STORAGE_UPLOAD_FAILED' }, 503);
        if (!s.documentQueue)
          return json({ id, status: 'queued', error: 'WORKER_UNCONFIGURED' }, 202);
        const job = await s.documentQueue.enqueue({
          tenantId,
          userId: principal.userId,
          documentId: id
        });
        return json({ id, jobId: job.id, status: 'queued' }, 202);
      } catch (error) {
        if (error instanceof PlanLimitError)
          return json({ error: 'PLAN_LIMIT_EXCEEDED', resource: error.resource }, 429);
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
                'SELECT id, public_id, name, welcome_message, language, instructions, response_style, chat_provider_credential_id, branding, allowed_domains, workspace_memory_enabled, personal_memory_enabled, auto_memory_capture_enabled, is_active, archived_at, created_at FROM chatbots WHERE tenant_id=app_tenant_id() ORDER BY archived_at NULLS FIRST, created_at DESC'
              )
              .then((x) => x.rows)
          )
        );
      if (r.method !== 'GET' && !csrf(r)) return json({ error: 'CSRF_INVALID' }, 403);
      if (r.method !== 'GET' && (await limited('chatbot', 30)))
        return json({ error: 'RATE_LIMITED' }, 429);
      const owner =
        principal.isSuperAdmin || principal.memberships.get(tenantId) === 'client_owner';
      if (bot && !uuidPattern.test(bot[2]!)) return json({ error: 'INVALID_CHATBOT' }, 400);
      if (r.method === 'POST' && bots) {
        const input = assistantSettings.safeParse(body);
        if (!input.success) return json({ error: 'INVALID_INPUT' }, 400);
        const v = input.data;
        if ((v.instructions !== undefined || v.chatProviderCredentialId !== undefined) && !owner)
          return json({ error: 'FORBIDDEN' }, 403);
        const name = v.name;
        try {
          const result = await s.database.withTenantScope(access, async (c) => {
            await enforcePlanLimits(c, [['chatbots', 1]]);
            if (
              v.chatProviderCredentialId &&
              !(
                await c.query(
                  "SELECT id FROM provider_credentials WHERE tenant_id=app_tenant_id() AND id=$1 AND kind='chat' AND replaced_at IS NULL FOR SHARE",
                  [v.chatProviderCredentialId]
                )
              ).rows.length
            )
              return null;
            return c.query(
              'INSERT INTO chatbots (tenant_id,name,welcome_message,language,instructions,response_style,branding,chat_provider_credential_id) VALUES (app_tenant_id(),$1,$2,$3,$4,$5,$6,$7) RETURNING id, public_id, name, welcome_message, language, instructions, response_style, chat_provider_credential_id, archived_at, allowed_domains, workspace_memory_enabled, personal_memory_enabled, auto_memory_capture_enabled, is_active',
              [
                name,
                v.welcomeMessage?.trim() || 'How can I help you today?',
                v.language?.trim() || 'en',
                v.instructions?.trim() || '',
                v.responseStyle?.trim() || 'professional',
                v.branding ?? {},
                v.chatProviderCredentialId ?? null
              ]
            );
          });
          if (!result) return json({ error: 'CHAT_PROVIDER_CONFIGURATION_UNAVAILABLE' }, 422);
          return json(result.rows[0], 201);
        } catch (error) {
          if (error instanceof PlanLimitError)
            return json({ error: 'PLAN_LIMIT_EXCEEDED', resource: error.resource }, 429);
          throw error;
        }
      }
      if (r.method === 'PATCH' && bot) {
        if (body && typeof body === 'object' && 'archived' in body) {
          if (!owner) return json({ error: 'FORBIDDEN' }, 403);
          const action = z.strictObject({ archived: z.boolean() }).safeParse(body);
          if (!action.success) return json({ error: 'INVALID_INPUT' }, 400);
          const archive = action.data.archived;
          return s.database.withTenantScope(access, async (c) => {
            const changed = await c.query(
              `UPDATE chatbots SET archived_at=CASE WHEN $2 THEN now() END,
              is_active=false,allow_workflow_rag=false,updated_at=now()
              WHERE tenant_id=app_tenant_id() AND id=$1 AND (archived_at IS NULL)=$2
              RETURNING id,archived_at,is_active`,
              [bot[2], archive]
            );
            if (!changed.rows.length) return json({ error: 'ASSISTANT_STATE_CONFLICT' }, 409);
            await c.query(
              "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),$1,'chatbot',$2)",
              [archive ? 'agent.archived' : 'agent.restored', bot[2]]
            );
            return json(changed.rows[0]);
          });
        }
        const parsed = assistantPatch.safeParse(body);
        if (!parsed.success) return json({ error: 'INVALID_CHATBOT_SETTINGS' }, 400);
        const v = parsed.data;
        if (
          !owner &&
          (v.instructions !== undefined ||
            v.chatProviderCredentialId !== undefined ||
            v.workspaceMemoryEnabled !== undefined ||
            v.personalMemoryEnabled !== undefined ||
            v.autoMemoryCaptureEnabled !== undefined ||
            v.allowedDomains !== undefined ||
            v.isActive !== undefined)
        )
          return json({ error: 'FORBIDDEN' }, 403);
        if (
          v.allowedDomains !== undefined &&
          (!Array.isArray(v.allowedDomains) ||
            v.allowedDomains.some((domain) => {
              try {
                const parsed = new URL(domain);
                return (
                  (s.config?.NODE_ENV === 'production' && !validWidgetOrigin(domain)) ||
                  !['http:', 'https:'].includes(parsed.protocol) ||
                  parsed.origin !== domain
                );
              } catch {
                return true;
              }
            }))
        )
          return json({ error: 'INVALID_ALLOWED_DOMAINS' }, 400);
        const updated = await s.database.withTenantScope(access, async (c) => {
          if (
            typeof v.chatProviderCredentialId === 'string' &&
            !(
              await c.query(
                "SELECT id FROM provider_credentials WHERE id=$1 AND tenant_id=app_tenant_id() AND kind='chat' AND replaced_at IS NULL FOR KEY SHARE",
                [v.chatProviderCredentialId]
              )
            ).rows.length
          )
            return null;
          return c.query(
            'UPDATE chatbots SET name=COALESCE($1,name),welcome_message=COALESCE($2,welcome_message),language=COALESCE($3,language),instructions=COALESCE($4,instructions),response_style=COALESCE($5,response_style),branding=COALESCE($6,branding),is_active=COALESCE($7,is_active),allowed_domains=COALESCE($8::jsonb,allowed_domains),workspace_memory_enabled=COALESCE($9,workspace_memory_enabled),personal_memory_enabled=COALESCE($10,personal_memory_enabled),auto_memory_capture_enabled=COALESCE($11,auto_memory_capture_enabled),chat_provider_credential_id=CASE WHEN $13::boolean THEN $14::uuid ELSE chat_provider_credential_id END,updated_at=now() WHERE id=$12 AND tenant_id=app_tenant_id() AND archived_at IS NULL RETURNING id,public_id,name,welcome_message,language,response_style,chat_provider_credential_id,is_active,allowed_domains,workspace_memory_enabled,personal_memory_enabled,auto_memory_capture_enabled',
            [
              v.name?.trim() || null,
              v.welcomeMessage?.trim() || null,
              v.language?.trim() || null,
              v.instructions?.trim() ?? null,
              v.responseStyle?.trim() || null,
              v.branding ?? null,
              v.isActive ?? null,
              v.allowedDomains === undefined ? null : JSON.stringify(v.allowedDomains),
              v.workspaceMemoryEnabled ?? null,
              v.personalMemoryEnabled ?? null,
              v.autoMemoryCaptureEnabled ?? null,
              bot[2],
              v.chatProviderCredentialId !== undefined,
              v.chatProviderCredentialId ?? null
            ]
          );
        });
        if (updated === null)
          return json({ error: 'CHAT_PROVIDER_CONFIGURATION_UNAVAILABLE' }, 422);
        return updated.rows[0] ? json(updated.rows[0]) : json({ error: 'NOT_FOUND' }, 404);
      }
      if (r.method === 'DELETE' && bot) {
        if (!owner) return json({ error: 'FORBIDDEN' }, 403);
        return await s.database.withTenantScope(access, async (c) => {
          const id = bot[2];
          // Lock the parent before checking references. A concurrent child insert
          // must not turn restricted sources into shared ones via ON DELETE SET NULL.
          const target = await c.query(
            'SELECT id FROM chatbots WHERE id=$1 AND tenant_id=app_tenant_id() FOR UPDATE',
            [id]
          );
          if (!target.rows.length) return json({ error: 'NOT_FOUND' }, 404);
          const linked = await c.query(
            `SELECT 1 WHERE EXISTS (
              SELECT 1 FROM knowledge_sources WHERE tenant_id=app_tenant_id() AND chatbot_id=$1
            ) OR EXISTS (
              SELECT 1 FROM conversations WHERE tenant_id=app_tenant_id() AND chatbot_id=$1
            )`,
            [id]
          );
          if (linked.rows.length) return json({ error: 'ASSISTANT_IN_USE' }, 409);
          await c.query(
            "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),'agent.deleted','chatbot',$1)",
            [id]
          );
          await c.query('DELETE FROM chatbots WHERE id=$1 AND tenant_id=app_tenant_id()', [id]);
          return json(null, 204);
        });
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
        if (!s.config?.APP_BASE_URL) return json({ error: 'MAIL_UNAVAILABLE' }, 503);
        await s.memberships.invite(
          principal,
          invite[1],
          v.email ?? '',
          v.role ?? '',
          s.mail,
          s.config.APP_BASE_URL
        );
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
    } catch (error) {
      if (error instanceof MailDeliveryError) return json({ error: 'MAIL_UNAVAILABLE' }, 503);
      return json({ error: 'FORBIDDEN' }, 403);
    }
  }
  return json({ error: 'NOT_FOUND' }, 404);
}
