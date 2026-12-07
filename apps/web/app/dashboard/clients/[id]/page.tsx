import { PageIntro } from '../../page-intro';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import TenantControls from './tenant-controls';
type Detail = {
  name: string;
  slug: string;
  status: string;
  usage: {
    chatbots: string;
    documents: string;
    storage_bytes: string;
    conversations: string;
    requests: string;
    tokens: string;
  };
  members: { user_id: string; email: string; role: string; status: string }[];
};
export default async function Tenant({ params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id,
    cookie = (await cookies()).toString();
  const r = await fetch(`${process.env.API_BASE_URL}/v1/admin/tenants/${id}`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (r.status === 401) redirect('/login');
  if (!r.ok) return <main className="state">Tenant unavailable or unauthorized.</main>;
  const t = (await r.json()) as Detail;
  return (
    <main className="page">
      <Link href="/dashboard/clients" className="back">
        ← Clients
      </Link>
      <PageIntro
        title={t.name}
        description="Review this account’s status, usage and members."
        section="Client account"
        icon="clients"
        scene="tenant"
      />
      <p className="sub">
        {t.slug} · {t.status.replace('_', ' ')}
      </p>
      <TenantControls id={id} status={t.status} />
      <div className="actions">
        <Link href={`/dashboard/support?tenant=${encodeURIComponent(id)}`}>Support tickets</Link>
        <Link href={`/dashboard/admin/billing?tenant=${encodeURIComponent(id)}`}>
          Manage billing
        </Link>
        <Link href={`/dashboard/audit?tenant=${encodeURIComponent(id)}`}>Tenant audit history</Link>
      </div>
      <section className="panel">
        <h2>Recorded usage</h2>
        <dl>
          {[
            ['Chatbots', t.usage.chatbots],
            ['Documents', t.usage.documents],
            ['Document storage (bytes)', t.usage.storage_bytes],
            ['Conversations', t.usage.conversations],
            ['Lifetime provider requests', t.usage.requests],
            ['Lifetime recorded tokens', t.usage.tokens]
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className="panel">
        <h2>Members</h2>
        {t.members.length === 0 ? (
          <p>No members assigned.</p>
        ) : (
          <div className="members">
            {t.members.map((m) => (
              <div key={m.user_id}>
                <span>{m.email}</span>
                <small>
                  {m.role.replace('_', ' ')} · {m.status}
                </small>
              </div>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
