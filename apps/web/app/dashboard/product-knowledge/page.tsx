import Link from 'next/link';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { PageIntro } from '../page-intro';
import Editor from './editor';
export type Article = {
  slug: string;
  title: string;
  category: string;
  revision: number;
  body?: string;
  state?: string;
  updated_at: string;
};
export default async function ProductKnowledge({
  searchParams
}: {
  searchParams: Promise<{
    revision?: string;
    slug?: string;
    q?: string;
    page?: string;
    edit?: string;
  }>;
}) {
  const q = await searchParams,
    headers = { cookie: (await cookies()).toString() },
    api = process.env.API_BASE_URL;
  const me = await fetch(api + '/v1/me', { headers, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Session unavailable.</main>;
  const admin = (await me.json()).isSuperAdmin,
    editing = q.edit === '1';
  if (editing && !admin) return <main className="state">Editor access denied.</main>;
  const filters = new URLSearchParams();
  for (const k of ['slug', 'q', 'page'] as const) if (q[k]) filters.set(k, q[k]!);
  const r = await fetch(
    api + (editing ? '/v1/admin/product-knowledge' : '/v1/product-knowledge') + '?' + filters,
    { headers, cache: 'no-store' }
  );
  if (!r.ok)
    return (
      <main className="state">
        Article unavailable. <Link href="/dashboard/product-knowledge">All guides</Link>
      </main>
    );
  const data = await r.json(),
    list: Article[] = data.articles ?? [],
    item: Article | undefined = q.slug ? (editing ? list[0] : data) : undefined;
  const href = (ed: boolean, slug?: string, page = 1) =>
    '/dashboard/product-knowledge?' +
    new URLSearchParams({
      ...(ed ? { edit: '1' } : {}),
      ...(slug ? { slug } : {}),
      ...(q.q ? { q: q.q } : {}),
      page: String(page)
    });
  if (!editing && q.slug && q.revision !== undefined && String(item?.revision) !== q.revision)
    return (
      <main className="state">
        The linked revision is no longer current.{' '}
        <Link href={href(false, q.slug)}>Review the new revision</Link>
      </main>
    );
  return (
    <main className="page">
      <PageIntro
        title="Product knowledge"
        section="Guides and policies"
        icon="knowledge-base"
        description="Find current platform guidance and check its publication date."
      />
      {admin && (
        <Link href={href(!editing)}>{editing ? 'View published guides' : 'Manage articles'}</Link>
      )}
      {!editing && !q.slug && (
        <form className="panel">
          <label>
            Search published articles
            <input name="q" defaultValue={q.q} maxLength={120} />
          </label>
          <button>Search</button>
        </form>
      )}
      {item && (
        <article className="panel">
          <h2>{item.title}</h2>
          <p>
            {item.category} · Revision {item.revision} · {item.updated_at}
          </p>
          <div style={{ whiteSpace: 'pre-wrap' }}>{item.body}</div>
        </article>
      )}
      {editing && (!q.slug || Number(q.page ?? 1) === 1) && (
        <Editor key={item?.slug + ':' + item?.revision} article={item} />
      )}
      {q.slug && <Link href={href(editing)}>All articles</Link>}
      {(!q.slug || editing) && (
        <section className="panel">
          <h2>{q.slug ? 'Revision history' : 'Articles'}</h2>
          {!list.length && <p>No articles found.</p>}
          {list.map((a) => (
            <article key={a.slug + a.revision}>
              <Link href={href(editing, a.slug)}>{a.title}</Link> · {a.category} · Revision{' '}
              {a.revision} {a.state}
              {q.slug && (
                <details>
                  <summary>Read revision</summary>
                  <p style={{ whiteSpace: 'pre-wrap' }}>{a.body}</p>
                </details>
              )}
            </article>
          ))}
          {Number(q.page ?? 1) > 1 && (
            <Link href={href(editing, q.slug, Number(q.page) - 1)}>Previous</Link>
          )}
          {data.hasNext && <Link href={href(editing, q.slug, Number(q.page ?? 1) + 1)}>Next</Link>}
        </section>
      )}
    </main>
  );
}
