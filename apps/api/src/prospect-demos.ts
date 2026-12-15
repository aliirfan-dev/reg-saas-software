import { randomBytes } from 'node:crypto';
import type { Database, ScopedClient, TenantScope } from '@rag/database';
import { hashToken } from '@rag/security';
import { z } from 'zod';
import { inspectWebsite, websiteUrl } from './demo-website.js';
const creation = z.strictObject({
  leadId: z.uuid(),
  website: z.string().max(1024),
  consent: z.literal(true),
  days: z.number().int().min(1).max(30)
});
const offer = z.strictObject({
  code: z.string().regex(/^[\w-]{43}$/),
  action: z.enum(['preview', 'convert'])
});
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const fields =
  "id,title,website,lead_id,expires_at,CASE WHEN converted_at IS NOT NULL THEN 'converted' WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at<=now() THEN 'expired' ELSE 'ready' END AS status";
const audit = (c: ScopedClient, action: string, id: string) =>
  c.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),$1,'prospect_demo',$2)",
    [action, id]
  );
export async function handleDemos(
  db: Database,
  scope: TenantScope,
  op: string,
  body: unknown,
  checkAllowance: (c: ScopedClient) => Promise<void>,
  inspect = inspectWebsite
) {
  if (op === 'list')
    return db.withTenantScope(scope, async (c) =>
      json(
        (
          await c.query(
            'SELECT ' +
              fields +
              ' FROM prospect_demos WHERE tenant_id=app_tenant_id() ORDER BY created_at DESC,id DESC LIMIT 100'
          )
        ).rows
      )
    );
  if (op === 'offer') {
    const parsed = offer.safeParse(body);
    if (!parsed.success) return json({ error: 'INVALID_OFFER' }, 400);
    const converting = parsed.data.action === 'convert';
    return db.withTenantScope(scope, async (c) => {
      const row = (
        await c.query('SELECT * FROM public.prospect_demo_offer($1,$2)', [
          hashToken(parsed.data.code),
          converting
        ])
      ).rows[0];
      if (!row) return json({ error: 'OFFER_UNAVAILABLE' }, 404);
      const welcome = 'Ask about ' + row.demo_title + '.';
      if (converting && !row.previously_claimed) {
        await checkAllowance(c);
        await c.query(
          'INSERT INTO chatbots(id,tenant_id,name,welcome_message,is_active) VALUES($1,app_tenant_id(),$2,$3,false)',
          [row.demo_id, row.demo_title, welcome]
        );
        await audit(c, 'demo.accepted', row.demo_id);
      }
      return json({
        title: row.demo_title,
        website: row.website_url,
        welcome,
        converted: converting || row.previously_claimed,
        chatbotId: converting || row.previously_claimed ? row.demo_id : null
      });
    });
  }
  if (op === 'create') {
    const req = creation.safeParse(body);
    if (!req.success) return json({ error: 'INVALID_DEMO' }, 400);
    try {
      websiteUrl(req.data.website);
    } catch {
      return json({ error: 'INVALID_WEBSITE' }, 400);
    }
    const lead = async (c: ScopedClient) =>
      (
        await c.query(
          'SELECT id FROM leads WHERE id=$1 AND tenant_id=app_tenant_id() AND email IS NOT NULL AND consented_at IS NOT NULL',
          [req.data.leadId]
        )
      ).rows[0];
    if (!(await db.withTenantScope(scope, lead))) return json({ error: 'LEAD_UNAVAILABLE' }, 404);
    let page;
    try {
      page = await inspect(req.data.website);
    } catch {
      return json({ error: 'WEBSITE_UNAVAILABLE' }, 422);
    }
    const key = randomBytes(32).toString('base64url');
    return db.withTenantScope(scope, async (c) => {
      await c.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('demos:'||app_tenant_id()::text,0))"
      );
      if (!(await lead(c))) return json({ error: 'LEAD_UNAVAILABLE' }, 404);
      if (
        (
          await c.query(
            'SELECT 1 FROM prospect_demos WHERE tenant_id=app_tenant_id() AND converted_at IS NULL AND revoked_at IS NULL AND expires_at>now() OFFSET 49 LIMIT 1'
          )
        ).rows.length
      )
        return json({ error: 'DEMO_CAPACITY' }, 429);
      const row = (
        await c.query(
          "INSERT INTO prospect_demos(tenant_id,lead_id,title,website,claim_hash,expires_at) VALUES(app_tenant_id(),$1,$2,$3,$4,now()+$5::int*interval '1 day') RETURNING " +
            fields,
          [req.data.leadId, page.title, page.url, hashToken(key), req.data.days]
        )
      ).rows[0]!;
      await audit(c, 'demo.created', row.id);
      return json({ ...row, code: key }, 201);
    });
  }
  const change = z
    .strictObject({
      id: z.uuid(),
      action: z.enum(['renew', 'revoke', 'purge']),
      days: z.number().int().min(1).max(30).optional()
    })
    .safeParse(body);
  if (!change.success) return json({ error: 'INVALID_INPUT' }, 400);
  const { id, action, days } = change.data;
  return db.withTenantScope(scope, async (c) => {
    const where = ' WHERE id=$1 AND tenant_id=app_tenant_id() AND converted_at IS NULL';
    const query =
      action === 'purge'
        ? 'DELETE FROM prospect_demos' +
          where +
          ' AND (revoked_at IS NOT NULL OR expires_at<=now())'
        : action === 'renew'
          ? "UPDATE prospect_demos SET expires_at=now()+$2::int*interval '1 day'" +
            where +
            ' AND revoked_at IS NULL AND expires_at>now()'
          : 'UPDATE prospect_demos SET revoked_at=COALESCE(revoked_at,now())' + where;
    const row = (
      await c.query(query + ' RETURNING id', action === 'renew' ? [id, days ?? 7] : [id])
    ).rows[0];
    if (!row) return json({ error: 'DEMO_UNAVAILABLE' }, 404);
    await audit(c, 'demo.' + action, id);
    return json({ id });
  });
}
