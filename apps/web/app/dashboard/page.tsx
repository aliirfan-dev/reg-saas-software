import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
const clientNav = [
  'Overview',
  'Chatbots',
  'Knowledge Base',
  'Conversations',
  'Customization',
  'Integrations',
  'Usage',
  'Billing',
  'Team',
  'Settings'
];
const adminNav = [
  'Overview',
  'Clients',
  'Chatbots',
  'Deployments',
  'Providers',
  'Usage',
  'Billing',
  'Support',
  'Logs',
  'Settings'
];
export default async function Dashboard() {
  const cookie = (await cookies()).toString();
  const api = process.env.API_BASE_URL;
  const response = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (response.status === 401) redirect('/login');
  if (!response.ok)
    return <main className="state">We couldn’t load your workspace. Please try again.</main>;
  const user = (await response.json()) as {
    isSuperAdmin: boolean;
    memberships: { tenantId: string; role: string }[];
  };
  const admin = user.isSuperAdmin;
  const nav = admin ? adminNav : clientNav;
  const data = admin
    ? await fetch(`${api}/v1/admin/overview`, { headers: { cookie }, cache: 'no-store' }).then(
        (r) => (r.ok ? r.json() : null)
      )
    : null;
  return (
    <main className="shell">
      <aside>
        <div className="brand">
          RAG<span>•</span>
        </div>
        <p className="workspace">{admin ? 'CONTROL ROOM' : 'YOUR WORKSPACE'}</p>
        {nav.map((n, i) => (
          <Link
            href={n === 'Clients' ? '/dashboard/clients' : n === 'Overview' ? '/dashboard' : '#'}
            className={i === 0 ? 'active' : ''}
            key={n}
          >
            {n}
          </Link>
        ))}
        <form action="/api/auth/logout" method="post">
          <button className="signout">Sign out</button>
        </form>
      </aside>
      <section className="content">
        <header>
          <div>
            <p className="eyebrow">{admin ? 'SUPER ADMIN' : 'CLIENT DASHBOARD'}</p>
            <h1>Overview</h1>
          </div>
        </header>
        <div className="notice">
          {admin
            ? 'Manage tenants and platform operations from a controlled, audited workspace.'
            : 'Your tenant data is isolated. Create a chatbot to begin building a knowledge assistant.'}
        </div>
        <div className="grid">
          <article>
            <p>{admin ? 'Clients' : 'Chatbots'}</p>
            <strong>{admin ? (data?.tenantCount ?? '—') : '0'}</strong>
            <span>{admin ? 'Database-backed tenants' : 'No chatbots configured yet'}</span>
          </article>
          <article>
            <p>{admin ? 'Users' : 'Knowledge sources'}</p>
            <strong>{admin ? (data?.userCount ?? '—') : '0'}</strong>
            <span>{admin ? 'Database-backed users' : 'No indexed documents'}</span>
          </article>
          <article>
            <p>Conversations</p>
            <strong>0</strong>
            <span>No recorded conversations</span>
          </article>
        </div>
        {!admin && (
          <Link className="button" href="/dashboard/workspace">
            Open workspace
          </Link>
        )}
        <section className="panel">
          <p className="eyebrow">GET STARTED</p>
          <h2>{admin ? 'Operate with tenant-safe controls.' : 'Build a grounded assistant.'}</h2>
          <p>
            All data shown in this workspace is authorization-scoped. Metrics remain empty until
            real activity is recorded.
          </p>
        </section>
      </section>
    </main>
  );
}
