import { PageIntro } from '../page-intro';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import AdminPagination, { readFilter, type FilterInput } from '../admin-pagination';
type Tenant = { id: string; name: string; slug: string; status: string };
export default async function Clients({ searchParams }: { searchParams: Promise<FilterInput> }) {
  const input = await searchParams;
  const query = new URLSearchParams();
  for (const key of ['q', 'status', 'page']) {
    const value = readFilter(input, key);
    if (value) query.set(key, value);
  }
  const cookie = (await cookies()).toString();
  const r = await fetch(`${process.env.API_BASE_URL}/v1/admin/tenants?${query}`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (r.status === 401) redirect('/login');
  if (r.status === 403)
    return <main className="state">This area is restricted to Super Admins.</main>;
  if (!r.ok) return <main className="state">Unable to load clients.</main>;
  const tenants = (await r.json()) as Tenant[];
  return (
    <main className="page">
      <Link href="/dashboard" className="back">
        ← Overview
      </Link>
      <PageIntro
        title="Clients"
        description="Find a tenant and open its usage, membership and billing records."
        section="Administration"
        icon="clients"
      />
      <form className="actions">
        <label>
          Search by name or slug
          <input name="q" maxLength={160} defaultValue={query.get('q') ?? ''} />
        </label>
        <label>
          Status
          <select name="status" defaultValue={query.get('status') ?? ''}>
            <option value="">All statuses</option>
            {[
              'trial',
              'active',
              'past_due',
              'grace_period',
              'suspended',
              'cancelled',
              'deleting'
            ].map((status) => (
              <option key={status} value={status}>
                {status.replace('_', ' ')}
              </option>
            ))}
          </select>
        </label>
        <button>Search</button>
        <Link href="/dashboard/clients">Clear filters</Link>
      </form>
      {tenants.length === 0 ? (
        <section className="panel">No tenants on this page match these filters.</section>
      ) : (
        <div className="table client-list">
          <div className="list-head" aria-hidden="true">
            <strong>Tenant</strong>
            <strong>Status</strong>
            <strong>Account</strong>
          </div>
          {tenants.map((t) => (
            <Link href={`/dashboard/clients/${t.id}`} key={t.id}>
              <span>
                {t.name}
                <small>{t.slug}</small>
              </span>
              <b className="status-tag">{t.status.replace('_', ' ')}</b>
              <em>View →</em>
            </Link>
          ))}
        </div>
      )}
      <AdminPagination
        path="/dashboard/clients"
        query={query}
        hasNext={r.headers.get('x-has-next') === 'true'}
      />
    </main>
  );
}
