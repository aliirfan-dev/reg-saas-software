import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import LeadsManager from './manager';
export default async function Leads() {
  const cookie = (await cookies()).toString(),
    api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  const tenantId = ((await me.json()) as { memberships: { tenantId: string }[] }).memberships[0]
    ?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const r = await fetch(`${api}/v1/tenants/${tenantId}/leads`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (!r.ok) return <main className="state">Unable to load leads.</main>;
  return (
    <>
      <LeadsManager tenantId={tenantId} initialLeads={await r.json()} />
      <Link href="/dashboard/demos">Prospect demos</Link>
    </>
  );
}
