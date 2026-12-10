import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { PageIntro } from '../page-intro';
import Manager from './manager';

export default async function McpConnections({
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
  const path = '/tenants/' + membership.tenantId + '/mcp';
  const response = await fetch(api + '/v1' + path, { headers, cache: 'no-store' });
  if (!response.ok) return <main className="state">Unable to load authorized clients.</main>;
  return (
    <main className="page">
      <PageIntro
        title="AI client connections"
        section="Workspace"
        icon="integrations"
        description="Connect an external MCP client to this workspace, review each grant and revoke access whenever needed."
      />
      <Manager path={'/api' + path} initial={await response.json()} />
    </main>
  );
}
