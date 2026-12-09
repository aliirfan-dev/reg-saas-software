import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { PageIntro } from '../page-intro';
import Manager from './manager';
export default async function Demos({
  searchParams
}: {
  searchParams: Promise<{ tenant?: string }>;
}) {
  const headers = { cookie: (await cookies()).toString() },
    api = process.env.API_BASE_URL;
  const me = await fetch(api + '/v1/me', { headers, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to verify your session.</main>;
  const identity = await me.json(),
    tenant = (await searchParams).tenant ?? identity.memberships[0]?.tenantId;
  if (
    typeof tenant !== 'string' ||
    !/^[a-f0-9-]{36}$/i.test(tenant) ||
    (!identity.isSuperAdmin &&
      !identity.memberships.some(
        (m: { tenantId: string; role: string }) =>
          m.tenantId === tenant && m.role === 'client_owner'
      ))
  )
    return <main className="state">Workspace owner access required.</main>;
  const base = api + '/v1/tenants/' + tenant;
  const [list, leads] = await Promise.all(
    ['/demos', '/leads'].map((p) => fetch(base + p, { headers, cache: 'no-store' }))
  );
  if (!list?.ok || !leads?.ok) return <main className="state">Unable to load demos.</main>;
  return (
    <main className="page">
      <PageIntro
        title="Prospect demos"
        section="Workspace"
        icon="leads"
        description="Prepare a private assistant preview for a consenting lead."
      />
      <Manager tenant={tenant} initial={await list.json()} leads={await leads.json()} />
    </main>
  );
}
