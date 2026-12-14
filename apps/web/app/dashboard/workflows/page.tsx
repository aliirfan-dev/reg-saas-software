import { selectedWorkspace } from '../selected-workspace';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { PageIntro } from '../page-intro';
import Studio from './studio';
export default async function Page({
  searchParams
}: {
  searchParams: Promise<{ tenant?: string | string[] }>;
}) {
  const headers = { cookie: (await cookies()).toString() },
    api = process.env.API_BASE_URL;
  const me = await fetch(api + '/v1/me', { headers, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  const membership = me.ok
    ? selectedWorkspace((await me.json()).memberships, (await searchParams).tenant)
    : null;
  if (membership?.role !== 'client_owner')
    return <main className="state">Workspace owner access required.</main>;
  const path = '/tenants/' + membership.tenantId + '/workflows';
  const r = await fetch(api + '/v1' + path, { headers, cache: 'no-store' });
  if (!r.ok) return <main className="state">Unable to load workflow studio.</main>;
  return (
    <main className="page">
      <PageIntro
        title="Workflow studio"
        section="Studio"
        icon="chatbots"
        description="Route questions to authorized assistants and review each execution."
      />
      <Studio key={path} path={'/api' + path} initial={await r.json()} />
    </main>
  );
}
