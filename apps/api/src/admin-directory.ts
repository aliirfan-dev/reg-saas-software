import type { Database, ScopedClient } from '@rag/database';
import { hashToken } from '@rag/security';

const statuses = [
  'trial',
  'active',
  'past_due',
  'grace_period',
  'suspended',
  'cancelled',
  'deleting'
];
export const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function pagination(params: URLSearchParams) {
  const page = Number(params.get('page') ?? '1');
  const size = Number(params.get('pageSize') ?? '25');
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 1000000 ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 100
  )
    return null;
  return { size, offset: (page - 1) * size };
}

function pageResponse(rows: unknown[], size: number) {
  return Response.json(rows.slice(0, size), {
    headers: {
      'x-has-next': String(rows.length > size),
      'cache-control': 'private, no-store'
    }
  });
}

function invalidFilter() {
  return Response.json({ error: 'INVALID_FILTER' }, { status: 400 });
}

export async function listTenants(database: Database, params: URLSearchParams) {
  const paging = pagination(params);
  const status = params.get('status') || null;
  const q = params.get('q')?.trim() ?? '';
  if (!paging || (status && !statuses.includes(status)) || q.length > 160) return invalidFilter();
  const result = await database.query(
    `SELECT id,name,slug,status,created_at FROM tenants
     WHERE ($1::tenant_status IS NULL OR status=$1)
       AND (strpos(lower(name),lower($2))>0 OR strpos(lower(slug),lower($2))>0)
     ORDER BY created_at DESC,id DESC LIMIT $3 OFFSET $4`,
    [status, q, paging.size + 1, paging.offset]
  );
  return pageResponse(result.rows, paging.size);
}

function validDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export async function listAudit(database: Database, token: string, params: URLSearchParams) {
  const paging = pagination(params);
  const tenant = params.get('tenant') || null;
  const action = params.get('action')?.trim() || null;
  const from = params.get('from') || null;
  const to = params.get('to') || null;
  if (
    !paging ||
    (tenant && !uuidPattern.test(tenant)) ||
    (action && action.length > 160) ||
    (from && !validDay(from)) ||
    (to && !validDay(to)) ||
    (from && to && from > to)
  )
    return invalidFilter();
  const result = await database.query(
    `SELECT * FROM public.admin_audit_events($1,$2,$3,$4,$5::timestamptz + interval '24 hours',$6,$7)
     ORDER BY created_at DESC,id DESC`,
    [
      hashToken(token),
      tenant,
      action,
      from ? from + 'T00:00:00Z' : null,
      to ? to + 'T00:00:00Z' : null,
      paging.offset,
      paging.size + 1
    ]
  );
  return pageResponse(result.rows, paging.size);
}

export async function tenantUsage(c: ScopedClient) {
  const { rows } = await c.query(`
    SELECT (SELECT count(*) FROM chatbots WHERE tenant_id=app_tenant_id())::text AS chatbots,
           (SELECT count(*) FROM conversations WHERE tenant_id=app_tenant_id())::text AS conversations,
           d.documents,d.storage_bytes,u.requests,u.tokens
    FROM (SELECT count(*)::text AS documents,
                 coalesce(sum(byte_size) FILTER (WHERE storage_key <> 'pending'),0)::text AS storage_bytes
          FROM documents WHERE tenant_id=app_tenant_id() AND deleted_at IS NULL) d
    CROSS JOIN (SELECT count(*)::text AS requests,coalesce(sum(input_tokens::bigint+output_tokens),0)::text AS tokens
                FROM usage_records WHERE tenant_id=app_tenant_id()) u`);
  return rows[0];
}
