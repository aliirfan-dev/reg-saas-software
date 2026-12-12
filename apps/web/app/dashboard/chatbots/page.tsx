import Link from 'next/link';
import { PageIntro } from '../page-intro';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import BotManager from './manager';
type Bot = {
  id: string;
  name: string;
  welcome_message: string;
  language: string;
  instructions: string;
  response_style: string;
  chat_provider_credential_id: string | null;
  public_id: string;
  allowed_domains: string[];
  workspace_memory_enabled: boolean;
  personal_memory_enabled: boolean;
  auto_memory_capture_enabled: boolean;
  is_active: boolean;
  archived_at: string | null;
};
type ChatProviderOption = { id: string; kind: string; provider: string; model: string };
export default async function Chatbots() {
  const cookie = (await cookies()).toString(),
    api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  const user = (await me.json()) as { memberships: { tenantId: string; role: string }[] };
  const tenantId = user.memberships[0]?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const r = await fetch(`${api}/v1/tenants/${tenantId}/chatbots`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (!r.ok) return <main className="state">Unable to load chatbots.</main>;
  const canPublish = user.memberships[0]?.role === 'client_owner';
  const configuredProviders = canPublish
    ? await fetch(`${api}/v1/tenants/${tenantId}/providers`, {
        headers: { cookie },
        cache: 'no-store'
      })
    : null;
  const chatProviders = configuredProviders?.ok
    ? ((await configuredProviders.json()) as ChatProviderOption[]).filter(
        (provider) => provider.kind === 'chat'
      )
    : [];
  return (
    <main className="page">
      <PageIntro
        title="Chatbots"
        description="Configure assistants and manage where their widgets can appear."
        section="Studio"
        icon="chatbots"
      />
      {user.memberships[0]?.role === 'client_owner' && (
        <Link href="/dashboard/workflows">Workflow studio</Link>
      )}
      <BotManager
        tenantId={tenantId}
        canPublish={canPublish}
        initialBots={(await r.json()) as Bot[]}
        chatProviders={chatProviders}
        publicRuntimeApi={api}
      />
    </main>
  );
}
