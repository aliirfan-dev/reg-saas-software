import { randomInt, randomUUID } from 'node:crypto';
import { hashPassword, verifyPassword } from '@rag/security';
import type { Database, TenantScope } from '@rag/database';
import { z } from 'zod';
export interface MobileDelivery {
  sendChallenge(input: {
    destination: string;
    code: string;
    challengeId: string;
    signal: AbortSignal;
  }): Promise<void>;
}
const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
const invalid = () => reply({ error: 'INVALID_VERIFICATION' }, 400);
export async function verifyPhone(
  db: Database,
  scope: TenantScope,
  adapter: MobileDelivery,
  sessionDigest: string,
  op: string,
  input: unknown
) {
  if (op === 'request') {
    const parsed = z
      .strictObject({ consent: z.literal(true), revision: z.number().int().positive() })
      .safeParse(input);
    if (!parsed.success) return invalid();
    const id = randomUUID(),
      code = String(randomInt(1000000)).padStart(6, '0');
    const hash = await hashPassword('phone:' + id + ':' + code);
    const destination = await db.withTenantScope(scope, async (c) => {
      const phone = (
        await c.query(
          `SELECT p.contact_phone FROM customer_profiles p JOIN tenant_memberships m ON m.tenant_id=p.tenant_id AND m.user_id=app_user_id() WHERE p.tenant_id=app_tenant_id() AND p.revision=$1 AND m.status='active' AND m.role='client_owner' FOR SHARE OF p,m`,
          [parsed.data.revision]
        )
      ).rows[0]?.contact_phone;
      if (!phone || !/^\+[1-9][0-9]{6,14}$/.test(phone)) return null;
      const result = await c.query(
        `INSERT INTO workspace_phone_verification(tenant_id,user_id,challenge_id,profile_revision,session_digest,code_hash,expires_at)
 VALUES(app_tenant_id(),app_user_id(),$1,$2,$3,$4,clock_timestamp()+interval '5 minutes')
 ON CONFLICT(tenant_id,user_id) DO UPDATE SET challenge_id=excluded.challenge_id,profile_revision=excluded.profile_revision,session_digest=excluded.session_digest,code_hash=excluded.code_hash,expires_at=excluded.expires_at,delivered=false,attempts=0,verified_at=NULL
 WHERE workspace_phone_verification.profile_revision<>excluded.profile_revision OR workspace_phone_verification.verified_at IS NULL RETURNING challenge_id`,
        [id, parsed.data.revision, sessionDigest, hash]
      );
      if (!result.rows.length) return null;
      await c.query(
        "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),'workspace.phone_consent','challenge',$1)",
        [id]
      );
      return phone as string;
    });
    if (!destination) return reply({ error: 'PROFILE_CHANGED_OR_VERIFIED' }, 409);
    try {
      await adapter.sendChallenge({
        destination,
        code,
        challengeId: id,
        signal: AbortSignal.timeout(10000)
      });
    } catch {
      return reply({ error: 'SMS_UNAVAILABLE' }, 503);
    }
    const saved = await db.withTenantScope(scope, (c) =>
      c.query(
        'UPDATE workspace_phone_verification SET delivered=true WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND challenge_id=$1 AND expires_at>clock_timestamp() RETURNING challenge_id',
        [id]
      )
    );
    return saved.rows.length
      ? reply({ status: 'sent' })
      : reply({ error: 'CHALLENGE_REPLACED' }, 409);
  }
  const check = z.strictObject({ code: z.string().regex(/^\d{6}$/) }).safeParse(input);
  if (!check.success) return invalid();
  return db.withTenantScope(scope, async (c) => {
    const row = (
      await c.query(
        `SELECT v.challenge_id,v.code_hash FROM workspace_phone_verification v
 JOIN customer_profiles p ON p.tenant_id=v.tenant_id AND p.revision=v.profile_revision
 JOIN tenant_memberships m ON m.tenant_id=v.tenant_id AND m.user_id=v.user_id
 WHERE v.tenant_id=app_tenant_id() AND v.user_id=app_user_id() AND v.session_digest=$1 AND v.delivered AND v.expires_at>clock_timestamp() AND v.verified_at IS NULL AND v.attempts<5 AND m.role='client_owner' AND m.status='active' FOR SHARE OF p,m FOR UPDATE OF v`,
        [sessionDigest]
      )
    ).rows[0];
    if (!row) return invalid();
    if (
      !(await verifyPassword(row.code_hash, 'phone:' + row.challenge_id + ':' + check.data.code))
    ) {
      await c.query(
        'UPDATE workspace_phone_verification SET attempts=attempts+1 WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND challenge_id=$1',
        [row.challenge_id]
      );
      return invalid();
    }
    const updated = await c.query(
      'UPDATE workspace_phone_verification SET code_hash=NULL,verified_at=clock_timestamp() WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND challenge_id=$1 AND expires_at>clock_timestamp() RETURNING verified_at',
      [row.challenge_id]
    );
    if (!updated.rows.length) return invalid();
    await c.query(
      "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),'workspace.phone_verified','challenge',$1)",
      [row.challenge_id]
    );
    return reply({ status: 'verified' });
  });
}
