import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { PageIntro } from '../page-intro';
import MemoryManager, { type Memory, type MemoryBot } from './manager';

export default async function MemoryPage() {
  const cookie = (await cookies()).toString();
  const api = process.env.API_BASE_URL;
  const meResponse = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (meResponse.status === 401) redirect('/login');
  if (!meResponse.ok) return <main className="state">Workspace access could not be checked.</main>;
  const me = (await meResponse.json()) as {
    memberships: { tenantId: string; role: string }[];
  };
  const membership = me.memberships[0];
  if (!membership) return <main className="state">No workspace is assigned to this account.</main>;
  const headers = { cookie };
  const [memoryResponse, botResponse] = await Promise.all([
    fetch(`${api}/v1/tenants/${membership.tenantId}/memories`, { headers, cache: 'no-store' }),
    fetch(`${api}/v1/tenants/${membership.tenantId}/chatbots`, { headers, cache: 'no-store' })
  ]);
  if (!memoryResponse.ok || !botResponse.ok)
    return <main className="state">Memory settings are unavailable. Reload to try again.</main>;
  return (
    <main className="page">
      <PageIntro
        title="Persistent memory"
        description="Keep approved workspace facts and your personal working context available to enabled chatbots. Memories expire automatically from retrieval and remain reviewable until deleted."
        section="Intelligence"
        icon="memory"
        scene="knowledge"
      />
      <MemoryManager
        tenantId={membership.tenantId}
        canManageWorkspace={membership.role === 'client_owner'}
        memories={(await memoryResponse.json()) as Memory[]}
        bots={(await botResponse.json()) as MemoryBot[]}
      />
    </main>
  );
}
