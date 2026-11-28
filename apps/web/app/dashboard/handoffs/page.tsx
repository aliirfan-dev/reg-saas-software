import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import HandoffManager from './manager';
export default async function Handoffs() {
  const cookie = (await cookies()).toString(),
    api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to load workspace.</main>;
  const tenantId = ((await me.json()) as { memberships: { tenantId: string }[] }).memberships[0]
    ?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const [handoffs, members, conversations] = await Promise.all([
    fetch(`${api}/v1/tenants/${tenantId}/handoffs`, { headers: { cookie }, cache: 'no-store' }),
    fetch(`${api}/v1/tenants/${tenantId}/members`, { headers: { cookie }, cache: 'no-store' }),
    fetch(`${api}/v1/tenants/${tenantId}/conversations`, {
      headers: { cookie },
      cache: 'no-store'
    })
  ]);
  if (!handoffs.ok || !members.ok || !conversations.ok)
    return <main className="state">Unable to load handoffs.</main>;
  return (
    <HandoffManager
      tenantId={tenantId}
      initialHandoffs={await handoffs.json()}
      members={await members.json()}
      conversations={await conversations.json()}
    />
  );
}
