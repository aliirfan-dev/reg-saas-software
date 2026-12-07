import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { PageIntro } from '../../../page-intro';
type Diagnostic = {
  chatbot: { name: string; enabled: boolean; allowedOrigins: string[] };
  documents: {
    total: number;
    with_matching_vectors: number;
    processing: number;
    failed: number;
    indexed: number;
  };
  usage: { last_answer_at: string | null; failed_last_day: number };
  providers: { kind: string; model: string; provider: string; validated_at: string | null }[];
  entitlement: { status: string; usageAllowed: boolean };
};
export default async function Diagnostics({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params,
    headers = { cookie: (await cookies()).toString() },
    api = process.env.API_BASE_URL;
  const me = await fetch(api + '/v1/me', { headers, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to check your session.</main>;
  const tenant = (await me.json()).memberships[0]?.tenantId;
  if (!tenant || !/^[a-f0-9-]{36}$/i.test(id))
    return <main className="state">Chatbot unavailable.</main>;
  const r = await fetch(api + '/v1/tenants/' + tenant + '/chatbots/' + id + '/diagnostics', {
    headers,
    cache: 'no-store'
  });
  if (!r.ok)
    return (
      <main className="state">
        Chatbot diagnostics unavailable. <Link href="/dashboard/chatbots">Back to chatbots</Link>
      </main>
    );
  const d = (await r.json()) as Diagnostic;
  return (
    <main className="page">
      <PageIntro
        title={d.chatbot.name}
        description="Inspect recorded requests, indexing progress and the current provider configuration."
        section="Chatbot diagnostics"
        icon="chatbots"
      />
      <section className="panel">
        <h2>Knowledge readiness</h2>
        <p>
          {d.documents.with_matching_vectors} of {d.documents.total} documents have vectors for the
          configured embedding model.
        </p>
        <p>
          {d.documents.indexed} indexed · {d.documents.processing} processing · {d.documents.failed}{' '}
          failed
        </p>
        <Link href="/dashboard/knowledge-base">Review documents</Link>
      </section>
      <section className="panel">
        <h2>Requests and access</h2>
        <p>
          Last recorded successful chat:{' '}
          {d.usage.last_answer_at
            ? new Date(d.usage.last_answer_at).toISOString()
            : 'None recorded'}
        </p>
        <p>Failed provider operations in the last 24 hours: {d.usage.failed_last_day}</p>
        <p>
          Subscription: {d.entitlement.status}. Usage{' '}
          {d.entitlement.usageAllowed
            ? 'permitted by subscription status'
            : 'blocked by subscription status'}
          .
        </p>
        <p>
          Public chatbot {d.chatbot.enabled ? 'enabled' : 'disabled'} ·{' '}
          {d.chatbot.allowedOrigins.length} configured origins
        </p>
      </section>
      <section className="panel">
        <h2>Configured providers</h2>
        {d.providers.length === 0 ? (
          <p>No providers configured.</p>
        ) : (
          d.providers.map((p) => (
            <p key={p.kind}>
              {p.kind} · {p.provider} · {p.model} ·{' '}
              {p.validated_at
                ? 'Last validated ' + new Date(p.validated_at).toISOString()
                : 'No validation recorded'}
            </p>
          ))
        )}
      </section>
      <Link href="/dashboard/chatbots">Back to chatbots</Link>
    </main>
  );
}
