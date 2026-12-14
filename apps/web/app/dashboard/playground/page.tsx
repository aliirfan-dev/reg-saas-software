import { selectedWorkspace } from '../selected-workspace';
import { PageIntro } from '../page-intro';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Playground from './playground';
export default async function PlaygroundPage({
  searchParams
}: {
  searchParams: Promise<{ chatbot?: string; tenant?: string | string[] }>;
}) {
  const cookie = (await cookies()).toString(),
    api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to load your workspace.</main>;
  const tenantId = selectedWorkspace(
    (await me.json()).memberships,
    (await searchParams).tenant
  )?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const bots = await fetch(`${api}/v1/tenants/${tenantId}/chatbots`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (!bots.ok) return <main className="state">Unable to load chatbots.</main>;
  const sources = await fetch(`${api}/v1/tenants/${tenantId}/knowledge-sources`, {
    headers: { cookie },
    cache: 'no-store'
  });
  return (
    <main className="page">
      <PageIntro
        title="RAG playground"
        description="Test an assistant against its indexed knowledge, by text or voice."
        section="Studio"
        icon="playground"
      />
      <Playground
        key={tenantId}
        preferredBot={(await searchParams).chatbot ?? ''}
        tenantId={tenantId}
        bots={(await bots.json()) as never[]}
        sources={sources.ok ? await sources.json() : null}
      />
    </main>
  );
}
