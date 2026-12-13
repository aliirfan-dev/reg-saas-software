import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { hashToken, hashPassword, verifyPassword } from '@rag/security';
import type { Database, TenantScope } from '@rag/database';
import type { MailAdapter } from './mail.js';

export async function verifyWorkspaceEmail(
  db: Database,
  scope: TenantScope,
  mail: MailAdapter,
  origin: string,
  op: string,
  input: unknown,
  sessionDigest: string
) {
  const send = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
  if (op === 'request') {
    const otp = String(randomInt(1000000)).padStart(6, '0'),
      link = randomBytes(32).toString('base64url'),
      id = randomUUID();
    const otpHash = await hashPassword('workspace-email:' + id + ':' + otp);
    const row = await db.withTenantScope(
      scope,
      async (c) =>
        (
          await c.query(
            `INSERT INTO workspace_email_verification(tenant_id,user_id,email,challenge_id,otp_hash,link_hash,expires_at,session_digest)
   SELECT app_tenant_id(),u.id,u.email,$1,$2,$3,clock_timestamp()+interval '10 minutes',$4 FROM users u
   WHERE u.id=app_user_id() AND u.status='active'
   ON CONFLICT(tenant_id,user_id) DO UPDATE SET email=excluded.email,challenge_id=excluded.challenge_id,
   otp_hash=excluded.otp_hash,link_hash=excluded.link_hash,expires_at=excluded.expires_at,session_digest=excluded.session_digest,attempts=0,delivered=false,verified_at=NULL
   WHERE workspace_email_verification.email<>excluded.email OR workspace_email_verification.verified_at IS NULL
   RETURNING email`,
            [id, otpHash, hashToken(link), sessionDigest]
          )
        ).rows[0]
    );
    if (!row) return send({ status: 'already_verified' });
    const url = new URL('/dashboard/workspace', origin);
    url.searchParams.set('tenant', scope.tenantId);
    url.hash = new URLSearchParams({ verifyEmail: link, workspace: scope.tenantId }).toString();
    try {
      await mail.send({
        to: row.email,
        subject: 'Verify your workspace email',
        text:
          'Use this code or open the link while signed into your workspace. Both expire in ten minutes.\n\n' +
          otp +
          '\n\n' +
          url.href
      });
    } catch {
      return send({ error: 'MAIL_UNAVAILABLE' }, 503);
    }
    const active = await db.withTenantScope(scope, (c) =>
      c.query(
        'UPDATE workspace_email_verification SET delivered=true WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND challenge_id=$1 RETURNING challenge_id',
        [id]
      )
    );
    return active.rows.length
      ? send({ status: 'sent' })
      : send({ error: 'CHALLENGE_REPLACED' }, 409);
  }
  const data = (input ?? {}) as Record<string, unknown>;
  const otp = typeof data.code === 'string' && /^\d{6}$/.test(data.code) ? data.code : null;
  const link =
    typeof data.link === 'string' && /^[A-Za-z0-9_-]{43}$/.test(data.link) ? data.link : null;
  if (Number(!!otp) + Number(!!link) !== 1) return send({ error: 'INVALID_VERIFICATION' }, 400);
  return db.withTenantScope(scope, async (c) => {
    const row = (
      await c.query(
        `SELECT v.challenge_id,v.otp_hash,v.link_hash FROM workspace_email_verification v JOIN users u ON u.id=v.user_id AND u.email=v.email AND u.status='active'
   WHERE v.tenant_id=app_tenant_id() AND v.user_id=app_user_id() AND v.session_digest=$1 AND v.delivered AND v.verified_at IS NULL AND v.expires_at>clock_timestamp() AND v.attempts<5 FOR UPDATE OF v`,
        [sessionDigest]
      )
    ).rows[0];
    if (!row) return send({ error: 'INVALID_VERIFICATION' }, 400);
    const valid = otp
      ? await verifyPassword(row.otp_hash, 'workspace-email:' + row.challenge_id + ':' + otp)
      : hashToken(link!) === row.link_hash;
    if (!valid) {
      await c.query(
        'UPDATE workspace_email_verification SET attempts=attempts+1 WHERE tenant_id=app_tenant_id() AND user_id=app_user_id()'
      );
      return send({ error: 'INVALID_VERIFICATION' }, 400);
    }
    const saved = await c.query(
      'UPDATE workspace_email_verification SET verified_at=clock_timestamp(),otp_hash=NULL,link_hash=NULL,session_digest=NULL WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND expires_at>clock_timestamp() RETURNING user_id'
    );
    if (!saved.rows.length) return send({ error: 'INVALID_VERIFICATION' }, 400);
    await c.query(
      "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),'workspace.email_verified','user',app_user_id())"
    );
    return send({ status: 'verified' });
  });
}
