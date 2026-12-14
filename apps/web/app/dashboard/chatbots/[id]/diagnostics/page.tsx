import { selectedWorkspace } from '../../../selected-workspace';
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
  usage: {
    last_answer_at: string | null;
    requests_last_day: number;
    tokens_last_day: string;
    estimated_cost_micros_last_day: string;
    average_latency_ms_last_day: number | null;
    latency_samples_last_day: number;
    failed_last_day: number;
    requests_last_30_days: number;
    tokens_last_30_days: string;
    estimated_cost_micros_last_30_days: string;
    average_latency_ms_last_30_days: number | null;
    latency_samples_last_30_days: number;
  };
  providers: { kind: string; model: string; provider: string; validated_at: string | null }[];
  entitlement: { status: string; usageAllowed: boolean };
};
export default async function Diagnostics({
  params,
  searchParams
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tenant?: string | string[] }>;
}) {
  const { id } = await params,
    headers = { cookie: (await cookies()).toString() },
    api = process.env.API_BASE_URL;
  const me = await fetch(api + '/v1/me', { headers, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to check your session.</main>;
  const tenant = selectedWorkspace(
    (await me.json()).memberships,
    (await searchParams).tenant
  )?.tenantId;
  if (!tenant || !/^[a-f0-9-]{36}$/i.test(id))
    return <main className="state">Chatbot unavailable.</main>;
  const r = await fetch(api + '/v1/tenants/' + tenant + '/chatbots/' + id + '/diagnostics', {
    headers,
    cache: 'no-store'
  });
  if (!r.ok)
    return (
      <main className="state">
        Chatbot diagnostics unavailable.{' '}
        <Link href={'/dashboard/chatbots?tenant=' + tenant}>Back to chatbots</Link>
      </main>
    );
  const d = (await r.json()) as Diagnostic;
  return (
    <main className="page chatbot-diagnostics">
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
        <Link href={'/dashboard/knowledge-base?tenant=' + tenant}>Review documents</Link>
      </section>
      <section className="panel">
        <h2>Execution analytics</h2>
        <p>
          Last recorded successful chat:{' '}
          {d.usage.last_answer_at
            ? new Date(d.usage.last_answer_at).toLocaleString()
            : 'None recorded'}
        </p>
        <div className="analytics-grid">
          <article>
            <h3>Last 24 hours</h3>
            <p>{d.usage.requests_last_day} provider requests</p>
            <p>{Number(d.usage.tokens_last_day).toLocaleString()} recorded tokens</p>
            <p>
              {d.usage.average_latency_ms_last_day === null
                ? 'Latency unavailable'
                : `${Math.round(d.usage.average_latency_ms_last_day)} ms average`}
              {d.usage.latency_samples_last_day > 0 &&
                ` · ${d.usage.latency_samples_last_day} measured calls`}
            </p>
            <p>
              {Number(d.usage.estimated_cost_micros_last_day) > 0
                ? `${Number(d.usage.estimated_cost_micros_last_day).toLocaleString()} recorded cost estimate · micros`
                : 'Provider cost estimate unavailable'}
            </p>
          </article>
          <article>
            <h3>Last 30 days</h3>
            <p>{d.usage.requests_last_30_days} provider requests</p>
            <p>{Number(d.usage.tokens_last_30_days).toLocaleString()} recorded tokens</p>
            <p>
              {d.usage.average_latency_ms_last_30_days === null
                ? 'Latency unavailable'
                : `${Math.round(d.usage.average_latency_ms_last_30_days)} ms average`}
              {d.usage.latency_samples_last_30_days > 0 &&
                ` · ${d.usage.latency_samples_last_30_days} measured calls`}
            </p>
            <p>
              {Number(d.usage.estimated_cost_micros_last_30_days) > 0
                ? `${Number(d.usage.estimated_cost_micros_last_30_days).toLocaleString()} recorded cost estimate · micros`
                : 'Provider cost estimate unavailable'}
            </p>
          </article>
        </div>
        <p>Failed provider operations in the last 24 hours: {d.usage.failed_last_day}</p>
        <p>
          These figures come from stored provider receipts. Cost is shown only when an estimate
          exists.
        </p>
      </section>
      <section className="panel">
        <h2>Requests and access</h2>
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
                ? 'Last validated ' + new Date(p.validated_at).toLocaleString()
                : 'No validation recorded'}
            </p>
          ))
        )}
      </section>
      <Link href={'/dashboard/chatbots?tenant=' + tenant}>Back to chatbots</Link>
    </main>
  );
}
