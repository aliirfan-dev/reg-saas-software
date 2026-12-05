import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import TeamManager from './team-manager';

export default async function Team() {
  const cookie = (await cookies()).toString();
  const api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to load your workspace.</main>;
  const user = (await me.json()) as {
    isSuperAdmin: boolean;
    memberships: { tenantId: string; role: string }[];
  };
  const membership = user.memberships[0],
    tenantId = membership?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const members = await fetch(`${api}/v1/tenants/${tenantId}/members`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (!members.ok) return <main className="state">Unable to load team members.</main>;
  return (
    <TeamManager
      canManage={user.isSuperAdmin || membership?.role === 'client_owner'}
      tenantId={tenantId}
      initialMembers={await members.json()}
    />
  );
}
