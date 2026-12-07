import Link from 'next/link';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { PageIntro } from '../../page-intro';
export default async function CustomerHealthPage({
  searchParams
}: {
  searchParams: Promise<{ tenant?: string }>;
}) {
  const headers = { cookie: (await cookies()).toString() },
    api = process.env.API_BASE_URL;
  const me = await fetch(api + '/v1/me', { headers, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Session unavailable.</main>;
  const { tenant } = await searchParams;
  const memberships = (await me.json()).memberships as { role: string; tenantId: string }[];
  const membership = tenant ? memberships.find((m) => m.tenantId === tenant) : memberships[0];
  if (membership?.role !== 'client_owner')
    return <main className="state">Workspace owner access required.</main>;
  const r = await fetch(api + '/v1/tenants/' + membership.tenantId + '/health-summary', {
    headers,
    cache: 'no-store'
  });
  if (!r.ok) return <main className="state">Workspace activity unavailable.</main>;
  const d = await r.json();
  return (
    <main className="page">
      <PageIntro
        title="Workspace activity"
        description="Review actual provider operations and support outcomes over the last 30 days."
        section="Customer success"
        icon="workspace"
      />
      <section className="panel">
        <h2>Provider activity</h2>
        <dl>
          {[
            ['Requests in the last 30 days', d.requests],
            ['Requests in the preceding 30 days', d.prior_requests],
            ['Failed operations in the last 30 days', d.failures],
            ['Recorded tokens in the last 30 days', d.recorded_tokens],
            ['Enabled chatbots', d.enabled_bots],
            ['Disabled chatbots', d.disabled_bots]
          ].map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className="panel">
        <h2>Support and subscription</h2>
        <p>
          {d.open_cases} open cases · {d.escalated_cases} escalated
        </p>
        <p>
          {d.mean_rating === null
            ? 'No resolution feedback in the last 30 days.'
            : d.mean_rating + '/5 average from ' + d.ratings + ' ratings in the last 30 days.'}
        </p>
        <p>
          Subscription: {d.subscriptionStatus}
          {d.periodEndsAt
            ? ' · Period ends ' + new Date(d.periodEndsAt).toISOString().slice(0, 10)
            : ''}
        </p>
        <Link href={'/dashboard/support?tenant=' + membership.tenantId}>Open support history</Link>
      </section>
      <Link href={'/dashboard/workspace?tenant=' + membership.tenantId}>Workspace setup</Link>
    </main>
  );
}
