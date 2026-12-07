import type { ScopedClient } from '@rag/database';
import { hashToken } from '@rag/security';
import { z } from 'zod';
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
const input = z.strictObject({
  slug,
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(20000),
  category: z.enum(['feature', 'guide', 'troubleshooting', 'integration', 'policy', 'release']),
  state: z.enum(['draft', 'published', 'withdrawn']),
  revision: z.number().int().min(0).max(2147483646)
});
const reply = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'cache-control': 'private, no-store' } });
export async function publishedArticles(c: ScopedClient, params: URLSearchParams) {
  const key = params.get('slug'),
    page = Number(params.get('page') ?? 1),
    q = params.get('q')?.trim() ?? '';
  if (
    (key !== null && !slug.safeParse(key).success) ||
    q.length > 120 ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 100000
  )
    return reply({ error: 'INVALID_FILTER' }, 400);
  if (key) {
    const row = (
      await c.query('SELECT * FROM public.current_product_articles() WHERE slug=$1', [key])
    ).rows[0];
    return row ? reply(row) : reply({ error: 'NOT_FOUND' }, 404);
  }
  const result = await c.query(
    "SELECT slug,revision,title,category,updated_at FROM public.current_product_articles() WHERE strpos(lower(title||' '||body),lower($1))>0 ORDER BY slug LIMIT 26 OFFSET $2",
    [q, (page - 1) * 25]
  );
  return reply({ articles: result.rows.slice(0, 25), hasNext: result.rows.length > 25 });
}
export async function editArticles(
  c: ScopedClient,
  method: string,
  params: URLSearchParams,
  body: unknown,
  token: string,
  user: string
) {
  await c.query("SELECT set_config('app.article_session',$1,true)", [hashToken(token)]);
  if (method === 'GET') {
    const key = params.get('slug'),
      page = Number(params.get('page') ?? 1);
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 100000 ||
      (key && !slug.safeParse(key).success)
    )
      return reply({ error: 'INVALID_FILTER' }, 400);
    const rows = key
      ? (
          await c.query(
            'SELECT slug,revision,title,category,body,state,updated_at FROM product_articles WHERE slug=$1 ORDER BY revision DESC LIMIT 26 OFFSET $2',
            [key, (page - 1) * 25]
          )
        ).rows
      : (
          await c.query(
            'SELECT DISTINCT ON(slug) slug,revision,title,category,state,updated_at FROM product_articles ORDER BY slug,revision DESC LIMIT 26 OFFSET $1',
            [(page - 1) * 25]
          )
        ).rows;
    return reply({ articles: rows.slice(0, 25), hasNext: rows.length > 25 });
  }
  const parsed = input.safeParse(body);
  if (!parsed.success || parsed.data.body.includes('\0') || parsed.data.title.includes('\0'))
    return reply({ error: 'INVALID_INPUT' }, 400);
  const a = parsed.data;
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('article:'||$1,0))", [a.slug]);
  const prior = (
    await c.query(
      'SELECT revision FROM product_articles WHERE slug=$1 ORDER BY revision DESC LIMIT 1',
      [a.slug]
    )
  ).rows[0];
  if ((prior?.revision ?? 0) !== a.revision) return reply({ error: 'ARTICLE_CHANGED' }, 409);
  const saved = (
    await c.query(
      'INSERT INTO product_articles(slug,revision,title,body,category,state,author_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING slug,revision,state',
      [a.slug, a.revision + 1, a.title, a.body, a.category, a.state, user]
    )
  ).rows[0];
  return reply(saved, 201);
}
