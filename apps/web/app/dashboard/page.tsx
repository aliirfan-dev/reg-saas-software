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
    <main className="content">
      <header>
        <div>
          <p className="eyebrow">{admin ? 'SUPER ADMIN' : 'CLIENT DASHBOARD'}</p>
          <h1>Overview</h1>
        </div>
      </header>
      <div className="grid">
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
      <section className="panel">
        <h2>{admin ? 'Client management' : 'Workspace tools'}</h2>
        <div className="actions">
          {admin ? (
            <>
              <Link className="button" href="/dashboard/clients">
                View clients
              </Link>
              <Link href="/dashboard/audit">Review audit log</Link>
            </>
          ) : (
            <>
              <Link className="button" href="/dashboard/workspace">
                Open workspace
              </Link>
              <Link href="/dashboard/playground">Open playground</Link>
            </>
          )}
        </div>
      </section>
    </main>
  );
}
