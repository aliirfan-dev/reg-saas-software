import { hashPassword } from '@rag/security';
import { AuthenticationService, cookieValue } from './auth.js';
import { MembershipService, type MailAdapter } from './memberships.js';
import { createCsrfToken, validCsrf, type PostgresRateLimiter } from './security.js';
import type { ApiConfig } from './config.js';

type Services = {
  auth: AuthenticationService;
  memberships: MembershipService;
  limiter: PostgresRateLimiter;
  mail: MailAdapter;
  config?: Pick<ApiConfig, 'NODE_ENV' | 'APP_BASE_URL'>;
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
