import { PageIntro } from '../page-intro';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import AdminPagination, { readFilter, type FilterInput } from '../admin-pagination';

type Event = {
  id: string;
  tenant_id: string | null;
  tenant_name: string | null;
  actor_user_id: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  created_at: string;
};
export default async function Audit({ searchParams }: { searchParams: Promise<FilterInput> }) {
  const input = await searchParams;
  const query = new URLSearchParams();
  for (const key of ['tenant', 'action', 'from', 'to', 'page']) {
    const value = readFilter(input, key);
    if (value) query.set(key, value);
  }
  const cookie = (await cookies()).toString();
  const response = await fetch(`${process.env.API_BASE_URL}/v1/admin/audit?${query}`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (response.status === 401) redirect('/login');
  if (response.status === 403)
    return <main className="state">This area is restricted to Super Admins.</main>;
  const records: Event[] = response.ok ? await response.json() : [];
  return (
    <main className="page">
      <Link href="/dashboard" className="back">
        ← Overview
      </Link>
      <PageIntro
        title="Audit history"
        description="Inspect administrative actions by tenant, event and date."
        section="Administration"
        icon="audit"
      />
      <form className="audit-filter stack">
        <div className="split">
          <label>
            Tenant ID
            <input name="tenant" defaultValue={query.get('tenant') ?? ''} />
          </label>
          <label>
            Action (exact match)
            <input name="action" defaultValue={query.get('action') ?? ''} maxLength={160} />
          </label>
          <label>
            From (UTC)
            <input type="date" name="from" defaultValue={query.get('from') ?? ''} />
          </label>
          <label>
            Through (UTC)
            <input type="date" name="to" defaultValue={query.get('to') ?? ''} />
          </label>
        </div>
        <div className="actions">
          <button>Apply filters</button>
          <Link href="/dashboard/audit">Clear filters</Link>
        </div>
      </form>
      {!response.ok ? (
        <p role="alert">
          {response.status === 400
            ? 'Check the tenant ID, dates and page number.'
            : 'Unable to load audit history.'}
        </p>
      ) : (
        <>
          {records.length === 0 ? (
            <p className="panel">No audit events on this page match these filters.</p>
          ) : (
            <div className="table">
              {records.map((event) => (
                <div key={event.id}>
                  <span>
                    <b>{event.action}</b>
                    <small>
                      {new Date(event.created_at).toISOString()} · {event.tenant_name ?? 'Platform'}
                    </small>
                    <small>
                      Actor {event.actor_user_id ?? 'unavailable'} · Target {event.target_type}{' '}
                      {event.target_id}
                    </small>
                  </span>
                </div>
              ))}
            </div>
          )}
          <AdminPagination
            path="/dashboard/audit"
            query={query}
            hasNext={response.headers.get('x-has-next') === 'true'}
          />
        </>
      )}
    </main>
  );
}
