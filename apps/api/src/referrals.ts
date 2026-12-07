import type { ScopedClient } from '@rag/database';
import { uuidPattern } from './admin-directory.js';
export async function referrals(c: ScopedClient, op: string, method: string, input: unknown) {
  const reply = (data: unknown, status = 200) =>
    Response.json(data, { status, headers: { 'cache-control': 'private, no-store' } });
  if (op === 'summary' && method === 'GET') {
    const row = (
      await c.query(`SELECT (SELECT code FROM referral_codes WHERE tenant_id=app_tenant_id()) AS code,
 (SELECT count(*) FROM referral_attributions WHERE referring_tenant=app_tenant_id())::integer AS referred,
 EXISTS(SELECT 1 FROM referral_attributions WHERE referred_tenant=app_tenant_id()) AS attributed`)
    ).rows[0];
    return reply(row);
  }
  if (method !== 'POST') return reply({ error: 'METHOD_NOT_ALLOWED' }, 405);
  if (op === 'issue') {
    const created = await c.query(
      'INSERT INTO referral_codes(tenant_id) VALUES(app_tenant_id()) ON CONFLICT DO NOTHING RETURNING code'
    );
    if (created.rows[0]) {
      await c.query(
        "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),'referral.code_created','tenant',app_tenant_id())"
      );
      return reply(created.rows[0], 201);
    }
    return reply(
      (await c.query('SELECT code FROM referral_codes WHERE tenant_id=app_tenant_id()')).rows[0]
    );
  }
  if (op !== 'claim') return reply({ error: 'METHOD_NOT_ALLOWED' }, 405);
  const data = input as { code?: unknown; consent?: unknown } | null;
  if (data?.consent !== true || typeof data.code !== 'string' || !uuidPattern.test(data.code))
    return reply({ error: 'INVALID_REFERRAL' }, 400);
  const result = (
    await c.query('SELECT public.claim_workspace_referral($1) AS result', [data.code])
  ).rows[0]!.result;
  if (result === 'claimed') return reply({ attributed: true });
  return result === 'already_attributed'
    ? reply({ error: 'ALREADY_ATTRIBUTED' }, 409)
    : reply({ error: 'INVALID_REFERRAL' }, 400);
}
