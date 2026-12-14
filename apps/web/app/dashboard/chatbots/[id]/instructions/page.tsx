import { selectedWorkspace } from '../../../selected-workspace';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { PageIntro } from '../../../page-intro';
import Editor from './editor';
export default async function Page({
  params,
  searchParams
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tenant?: string | string[] }>;
}) {
  const { id } = await params;
  const api = process.env.API_BASE_URL,
    headers = { cookie: (await cookies()).toString() };
  const me = await fetch(api + '/v1/me', { headers, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  const workspace = me.ok
    ? selectedWorkspace((await me.json()).memberships, (await searchParams).tenant)
    : null;
  if (!workspace || workspace.role !== 'client_owner' || !/^[a-f0-9-]{36}$/i.test(id))
    return <main className="state">Workspace owner access required.</main>;
  const path = '/tenants/' + workspace.tenantId + '/chatbots/' + id + '/revisions';
  const result = await fetch(api + '/v1' + path, { headers, cache: 'no-store' });
  if (!result.ok)
    return (
      <main className="state">
        Unable to load assistant instructions.{' '}
        <Link href={'/dashboard/chatbots?tenant=' + workspace.tenantId}>Return to chatbots</Link>
      </main>
    );
  return (
    <main className="page">
      <PageIntro
        title="Assistant instructions"
        section="Studio"
        icon="chatbots"
        description="Publish instructions for this assistant or restore a previous version."
      />
      <Editor key={path} path={'/api' + path} initial={await result.json()} />
      <Link href={'/dashboard/playground?chatbot=' + id + '&tenant=' + workspace.tenantId}>
        Open RAG playground
      </Link>
    </main>
  );
}
