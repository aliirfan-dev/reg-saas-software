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
        <h2>Plan capacity</h2>
        <p>
          {d.capacity.allowed
            ? 'Requests and tokens include outstanding reservations. No cap means no configured limit.'
            : 'Subscription access is unavailable. No remaining capacity can be used.'}
        </p>
        {d.capacity.periodStart && (
          <p>
            Period starts {new Date(d.capacity.periodStart).toISOString().slice(0, 10)} ·{' '}
            {d.capacity.reservedTokens} reserved tokens
          </p>
        )}
        <dl className="stack">
          {d.capacity.resources.map(
            (entry: {
              resource: string;
              limit: number | null;
              used: string | null;
              remaining: string | null;
            }) => (
              <div key={entry.resource} style={{ flexWrap: 'wrap', rowGap: '0.25rem' }}>
                <dt>
                  {entry.resource === 'storageBytes'
                    ? 'Storage (bytes)'
                    : entry.resource[0]!.toUpperCase() + entry.resource.slice(1)}
                </dt>
                <dd>
                  {entry.used === null ? 'No active measurement period' : entry.used + ' used'} ·{' '}
                  {entry.limit === null ? 'No cap' : 'Limit ' + entry.limit}
                  {entry.remaining !== null ? ' · ' + entry.remaining + ' remaining' : ''}
                </dd>
              </div>
            )
          )}
        </dl>
      </section>
      <section className="panel" id="observations">
        <h2>Workspace visits</h2>
        <p>
          First overview or workspace visit per signed-in session, recorded since tracking began.
          Direct visits to other pages are excluded.
        </p>
        <p>Sessions observed in 30 days · {d.observations.sessions}</p>
        <p>Previous 30 days · {d.observations.previous}</p>
        {d.observations.last && (
          <p>
            Most recent entry in 60 days ·{' '}
            {new Date(d.observations.last).toISOString().slice(0, 19).replace('T', ' ')} UTC
          </p>
        )}
        <h2>Response time by operation</h2>
        <p>
          Successful timed operations only, last seven calendar days in UTC. Days without samples
          are omitted.
        </p>
        {!d.observations.series.length && <p>No response times recorded yet.</p>}
        {d.observations.series.map(
          (s: { day: string; kind: string; samples: number; median: number; p95: number }) => (
            <article key={s.day + s.kind}>
              <strong>
                {s.day} · {s.kind}
              </strong>
              <p>
                {s.samples} measured · median {s.median} ms · p95 {s.p95} ms
              </p>
            </article>
          )
        )}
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
