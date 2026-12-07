import { z } from 'zod';
import type { ScopedClient } from '@rag/database';
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => Array.from(s).every((char) => char.charCodeAt(0) >= 32));
const schema = z.strictObject({
  businessName: text(160),
  industry: text(120).nullable(),
  countryCode: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .nullable(),
  timeZone: text(80).refine((s) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: s });
      return true;
    } catch {
      return false;
    }
  }),
  contactPhone: z
    .string()
    .regex(/^\+[1-9][0-9]{6,14}$/)
    .nullable(),
  revision: z.number().int().min(0).max(2147483646)
});
const columns = 'business_name,industry,country_code,time_zone,contact_phone,revision,updated_at';
export async function customerProfile(c: ScopedClient, method: string, input: unknown) {
  const response = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
  if (method === 'GET')
    return response(
      (
        await c.query(
          'SELECT ' + columns + ' FROM customer_profiles WHERE tenant_id=app_tenant_id()'
        )
      ).rows[0] ?? null
    );
  const check = schema.safeParse(input);
  if (!check.success) return response({ error: 'INVALID_PROFILE' }, 400);
  const v = check.data,
    values = [v.businessName, v.industry, v.countryCode, v.timeZone, v.contactPhone];
  const result =
    v.revision === 0
      ? await c.query(
          'INSERT INTO customer_profiles(tenant_id,business_name,industry,country_code,time_zone,contact_phone) VALUES(app_tenant_id(),$1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING ' +
            columns,
          values
        )
      : await c.query(
          'UPDATE customer_profiles SET business_name=$1,industry=$2,country_code=$3,time_zone=$4,contact_phone=$5,revision=revision+1,updated_at=now() WHERE tenant_id=app_tenant_id() AND revision=$6 RETURNING ' +
            columns,
          [...values, v.revision]
        );
  if (!result.rows[0]) return response({ error: 'PROFILE_CHANGED' }, 409);
  await c.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),'customer.profile_updated','tenant',app_tenant_id())"
  );
  return response(result.rows[0]);
}
