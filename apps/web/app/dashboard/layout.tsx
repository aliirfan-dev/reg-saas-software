import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Navigation from './navigation';
export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const response = await fetch(process.env.API_BASE_URL + '/v1/me', {
    headers: { cookie: (await cookies()).toString() },
    cache: 'no-store'
  });
  if (response.status === 401) redirect('/login');
  if (!response.ok)
    return (
      <main className="state">
        <h1>Workspace unavailable</h1>
        <p>Your session could not be checked. Reload to try again.</p>
        <a href="/dashboard">Reload workspace</a>
      </main>
    );
  const identity = (await response.json()) as {
    isSuperAdmin: boolean;
    memberships: { role: string }[];
  };
  return (
    <div className="shell" data-console={identity.isSuperAdmin ? 'platform' : 'client'}>
      <a href="#workspace-content" className="skip-link">
        Skip to content
      </a>
      <Navigation
        admin={identity.isSuperAdmin}
        member={identity.memberships.length > 0}
        owner={identity.memberships[0]?.role === 'client_owner'}
      />
      <div id="workspace-content" tabIndex={-1}>
        <div className="console-bar">
          <span>
            RAG+ <b>/</b> {identity.isSuperAdmin ? 'Platform console' : 'Workspace console'}
          </span>
          <span className="access-label">
            {identity.isSuperAdmin
              ? 'Super Admin'
              : identity.memberships[0]?.role === 'client_owner'
                ? 'Workspace owner'
                : identity.memberships.length
                  ? 'Workspace member'
                  : 'Account'}
          </span>
        </div>
        {children}
      </div>
    </div>
  );
}
