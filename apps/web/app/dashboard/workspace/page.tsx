import { PageIntro } from '../page-intro';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';

export default async function Workspace() {
  const cookie = (await cookies()).toString();
  const api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to load your identity.</main>;
  const user = (await me.json()) as { memberships: { tenantId: string }[] };
  const tenantId = user.memberships[0]?.tenantId;
  if (!tenantId)
    return <main className="state">No client workspace is assigned to this account.</main>;
  const response = await fetch(`${api}/v1/tenants/${tenantId}/workspace`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (response.status === 403)
    return <main className="state">You are not authorized for this workspace.</main>;
  if (!response.ok) return <main className="state">Unable to load workspace data.</main>;
  const data = (await response.json()) as {
    chatbotCount: number;
    documentCount: number;
    memberCount: number;
  };
  return (
    <main className="page">
      <Link className="back" href="/dashboard">
        ← Overview
      </Link>
      <PageIntro
        title="Workspace"
        description="Manage the people, assistants and documents in your workspace."
        section="Directory"
        icon="workspace"
      />
      <div className="grid">
        <article>
          <p>Chatbots</p>
          <strong>{data.chatbotCount}</strong>
          <span>{data.chatbotCount ? 'Configured chatbots' : 'No chatbots configured'}</span>
        </article>
        <article>
          <p>Documents</p>
          <strong>{data.documentCount}</strong>
          <span>{data.documentCount ? 'Uploaded documents' : 'No documents yet'}</span>
        </article>
        <article>
          <p>Team members</p>
          <strong>{data.memberCount}</strong>
          <span>Authorized tenant members</span>
        </article>
      </div>
      <section className="panel">
        <h2>Bot management</h2>
        <div className="actions">
          <Link className="button" href="/dashboard/chatbots">
            Manage chatbots
          </Link>
          <Link href="/dashboard/knowledge-base">Open knowledge base</Link>
        </div>
      </section>
    </main>
  );
}
