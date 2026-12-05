import { PageIntro } from '../page-intro';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import ProviderManager from './provider-manager';

export default async function ProvidersPage() {
  const cookie = (await cookies()).toString();
  const api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to load your workspace.</main>;
  const tenantId = ((await me.json()) as { memberships: { tenantId: string }[] }).memberships[0]
    ?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const providers = await fetch(`${api}/v1/tenants/${tenantId}/providers`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (providers.status === 403)
    return (
      <main className="state">
        Only workspace owners and platform administrators can manage provider credentials.
      </main>
    );
  if (!providers.ok) return <main className="state">Unable to load provider settings.</main>;
  return (
    <main className="page">
      <PageIntro
        title="AI providers"
        description="Connect the models that generate answers and index your documents."
        section="Configuration"
        icon="providers"
      />
      <ProviderManager tenantId={tenantId} initial={(await providers.json()) as never[]} />
    </main>
  );
}
