import WorkspaceEntry from './workspace-entry';
import { Glyph } from './glyph';
import { PageIntro } from './page-intro';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
export default async function Dashboard() {
  const cookie = (await cookies()).toString();
  const api = process.env.API_BASE_URL;
  const response = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (response.status === 401) redirect('/login');
  if (!response.ok)
    return <main className="state">We could not load your workspace. Please try again.</main>;
  const user = (await response.json()) as {
    isSuperAdmin: boolean;
    memberships: { tenantId: string; role: string }[];
  };
  const admin = user.isSuperAdmin;
  const data = admin
    ? await fetch(`${api}/v1/admin/overview`, { headers: { cookie }, cache: 'no-store' }).then(
        (r) => (r.ok ? r.json() : null)
      )
    : null;
  const tenantId = user.memberships[0]?.tenantId;
  const workspace =
    !admin && tenantId
      ? await fetch(`${api}/v1/tenants/${tenantId}/workspace`, {
          headers: { cookie },
          cache: 'no-store'
        }).then((r) => (r.ok ? r.json() : null))
      : null;
  return (
    <main className="content overview-layout">
      {workspace && tenantId && <WorkspaceEntry tenant={tenantId} />}
      <PageIntro
        title={admin ? 'Platform overview' : 'Workspace overview'}
        description={
          admin
            ? 'Review client accounts, platform activity and billing.'
            : 'A view of your chatbots, indexed knowledge and conversations.'
        }
        section={admin ? 'Administration' : 'Workspace'}
        icon="overview"
        scene={admin ? 'infrastructure' : 'overview'}
        cover
      />
      <div className="grid overview-metrics">
        <article>
          <p>{admin ? 'Clients' : 'Chatbots'}</p>
          <strong>{admin ? (data?.tenantCount ?? '—') : (workspace?.chatbotCount ?? '—')}</strong>
          <span>{admin ? 'Tenant accounts' : 'Configured chatbots'}</span>
        </article>
        <article>
          <p>{admin ? 'Users' : 'Knowledge sources'}</p>
          <strong>
            {admin ? (data?.userCount ?? '—') : (workspace?.indexedDocumentCount ?? '—')}
          </strong>
          <span>{admin ? 'Registered accounts' : 'Indexed documents'}</span>
        </article>
        {!admin && (
          <article>
            <p>Conversations</p>
            <strong>{workspace?.conversationCount ?? '—'}</strong>
            <span>Recorded conversations</span>
          </article>
        )}
      </div>
      {(admin ? !data : !workspace) && (
        <p role="status" className="notice">
          {!admin && !tenantId
            ? 'No workspace is assigned to this account.'
            : 'Overview totals are unavailable. Reload to try again.'}
        </p>
      )}
      <section className="workspace-directory">
        <h2>{admin ? 'Platform management' : 'Workspace tools'}</h2>
        {(admin
          ? [
              ['clients', 'Clients', 'Tenant accounts, memberships and usage'],
              ['admin/billing', 'Manual billing', 'Plans, subscriptions and payments'],
              ['audit', 'Audit history', 'Administrative changes and events']
            ]
          : [
              ['workspace', 'Workspace', 'Assistants, documents and collaborators'],
              ['knowledge-base', 'Knowledge base', 'Upload and index source material'],
              ['playground', 'Playground', 'Test answers against your sources']
            ]
        ).map(([path, title, detail]) => (
          <Link href={'/dashboard/' + path} key={path}>
            <Glyph name={path?.split('/').pop() ?? 'workspace'} />
            <span>
              <strong>{title}</strong>
              <small>{detail}</small>
            </span>
            <b aria-hidden="true">↗</b>
          </Link>
        ))}
      </section>
    </main>
  );
}
