import { selectedWorkspace } from '../selected-workspace';
import { PageIntro } from '../page-intro';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import KnowledgeManager from './knowledge-manager';
export default async function KnowledgeBasePage({
  searchParams
}: {
  searchParams: Promise<{ tenant?: string | string[] }>;
}) {
  const cookie = (await cookies()).toString(),
    api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to load your workspace.</main>;
  const membership = selectedWorkspace((await me.json()).memberships, (await searchParams).tenant);
  const tenantId = membership?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const headers = { cookie };
  const [docs, bots, sources] = await Promise.all([
    fetch(`${api}/v1/tenants/${tenantId}/documents`, { headers, cache: 'no-store' }),
    fetch(`${api}/v1/tenants/${tenantId}/chatbots`, { headers, cache: 'no-store' }),
    fetch(`${api}/v1/tenants/${tenantId}/knowledge-sources`, { headers, cache: 'no-store' })
  ]);
  if (![docs, bots, sources].every((r) => r.ok))
    return <main className="state">Unable to load knowledge base.</main>;
  return (
    <main className="page">
      <PageIntro
        title="Knowledge base"
        description="Organize source material and follow documents from upload to indexing."
        section="Library"
        icon="knowledge-base"
      />
      <KnowledgeManager
        canImport={membership.role === 'client_owner'}
        key={tenantId}
        tenantId={tenantId}
        documents={(await docs.json()) as never[]}
        bots={(await bots.json()) as never[]}
        sources={(await sources.json()) as never[]}
      />
    </main>
  );
}
