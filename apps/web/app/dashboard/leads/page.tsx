import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import LeadsManager from './manager';
export default async function Leads({
  searchParams
}: {
  searchParams: Promise<{ q?: string; status?: string; follow?: string; page?: string }>;
}) {
  const input = await searchParams;
  const filters = new URLSearchParams({
    q: input.q ?? '',
    status: input.status ?? '',
    follow: input.follow ?? '',
    page: input.page ?? '1'
  });
  const cookie = (await cookies()).toString(),
    api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Session unavailable.</main>;
  const member = (await me.json()).memberships[0];
  const tenantId = member?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const r = await fetch(`${api}/v1/tenants/${tenantId}/leads?${filters}`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (!r.ok)
    return (
      <main className="state">
        Unable to load leads. <Link href="/dashboard/leads">Reset filters</Link>
      </main>
    );
  const data = await r.json();
  return (
    <>
      <LeadsManager
        key={tenantId + filters.toString()}
        tenantId={tenantId}
        owner={member.role === 'client_owner'}
        policy={data.policy}
        initialLeads={data.items}
        hasNext={data.hasNext}
        query={filters.toString()}
      />
      <Link href="/dashboard/demos">Prospect demos</Link>
    </>
  );
}
