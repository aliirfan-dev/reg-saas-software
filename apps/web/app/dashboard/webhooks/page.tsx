import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { PageIntro } from '../page-intro';
import Studio from './manager';
export default async function Page({
  searchParams
}: {
  searchParams: Promise<{ tenant?: string }>;
}) {
  const { tenant } = await searchParams;
  const headers = { cookie: (await cookies()).toString() },
    api = process.env.API_BASE_URL;
  const me = await fetch(api + '/v1/me', { headers, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  const memberships: { tenantId: string; role: string }[] = me.ok
    ? (await me.json()).memberships
    : [];
  const membership = tenant ? memberships.find((m) => m.tenantId === tenant) : memberships[0];
  if (membership?.role !== 'client_owner')
    return <main className="state">Workspace owner access required.</main>;
  const path = '/tenants/' + membership.tenantId + '/webhooks';
  const r = await fetch(api + '/v1' + path, { headers, cache: 'no-store' });
  if (!r.ok) return <main className="state">Unable to load event deliveries.</main>;
  return (
    <main className="page">
      <PageIntro
        title="Signed webhooks"
        section="Studio"
        icon="chatbots"
        description="Send signed notifications to your HTTPS endpoints and review delivery attempts."
      />
      <Studio path={'/api' + path} initial={await r.json()} />
    </main>
  );
}
