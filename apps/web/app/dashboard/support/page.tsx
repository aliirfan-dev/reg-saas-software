import GuidePicker from './guide-picker';
import CaseActions from './case-actions';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { PageIntro } from '../page-intro';
import AgentPermissions from './agent-permissions';
import SupportForm from './support-form';

type Ticket = {
  revision: string;
  id: string;
  subject: string;
  category: string;
  conversation_id: string | null;
  priority: string;
  department: string;
  assigned_to: string | null;
  triage_revision: number;
  description: string;
  status: string;
};
export default async function Support({
  searchParams
}: {
  searchParams: Promise<{
    tenant?: string;
    ticket?: string;
    page?: string;
    before?: string;
    guides?: string;
    guidePage?: string;
    conversation?: string;
  }>;
}) {
  const q = await searchParams,
    headers = { cookie: (await cookies()).toString() },
    api = process.env.API_BASE_URL;
  const me = await fetch(api + '/v1/me', { headers, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to load your session.</main>;
  const identity = (await me.json()) as {
    isSuperAdmin: boolean;
    memberships: { tenantId: string; role: string }[];
  };
  const tenant = q.tenant ?? identity.memberships[0]?.tenantId;
  if (
    !tenant ||
    (!identity.isSuperAdmin && !identity.memberships.some((m) => m.tenantId === tenant))
  )
    return <main className="state">Workspace unavailable.</main>;
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  if (!uuid.test(tenant) || (q.ticket && !uuid.test(q.ticket)))
    return <main className="state">Invalid ticket or workspace.</main>;
  const home = '/dashboard/support?tenant=' + tenant;
  const base = api + '/v1/tenants/' + tenant + '/support-tickets';
  const page = Number(q.page ?? 1);
  const url = q.ticket
    ? base + '/' + q.ticket + (q.before ? '?before=' + encodeURIComponent(q.before) : '')
    : base + '?page=' + page;
  const response = await fetch(url, { headers, cache: 'no-store' });
  if (!response.ok)
    return (
      <main className="state">
        Support records unavailable. <Link href={home}>Return to tickets</Link>
      </main>
    );
  const owner = identity.memberships.some(
    (m) => m.tenantId === tenant && m.role === 'client_owner'
  );
  const directory =
    !q.ticket && (owner || identity.isSuperAdmin)
      ? await fetch(api + '/v1/tenants/' + tenant + '/support-access/agents', {
          headers,
          cache: 'no-store'
        })
      : null;
  const agents = directory?.ok ? await directory.json() : null;
  const grants =
    agents && owner
      ? await fetch(api + '/v1/tenants/' + tenant + '/support-access/grants', {
          headers,
          cache: 'no-store'
        })
      : null;
  const data = (await response.json()) as {
    activity: { action: string; created_at: string }[];
    guides: { slug: string; revision: number; title: string }[];
    feedback: { rating: number; comment: string; created_at: string }[];
    tickets: Ticket[];
    hasNext: boolean;
    ticket: Ticket;
    operator?: string | null;
    updates: {
      id: string;
      message: string;
      status: string;
      actor_kind: string;
      created_at: string;
    }[];
    hasOlder: boolean;
  };
  const staffPicker = q.ticket && identity.isSuperAdmin && data.ticket.status !== 'closed';
  const term = q.guides?.slice(0, 120) ?? '';
  const guidePage = /^[1-9]\d{0,4}$/.test(q.guidePage ?? '') ? Number(q.guidePage) : 1;
  const guideUrl = (page: number) =>
    home +
    '&ticket=' +
    q.ticket +
    '&guides=' +
    encodeURIComponent(term) +
    '&guidePage=' +
    page +
    '#guides';
  const library = staffPicker
    ? await fetch(
        api + '/v1/product-knowledge?' + new URLSearchParams({ q: term, page: String(guidePage) }),
        { headers, cache: 'no-store' }
      )
    : null;
  const choices = library?.ok ? await library.json() : null;
  return (
    <main className="page">
      <PageIntro
        title="Customer support"
        description="Contact platform support and follow your workspace’s cases."
        section="Workspace support"
        icon="handoffs"
      />
      {q.ticket ? (
        <>
          <Link href={home}>All tickets</Link>
          <section className="panel">
            <h2>{data.ticket.subject}</h2>
            <p>
              {data.ticket.category} · {data.ticket.status.replaceAll('_', ' ')}
            </p>
            <p>{data.ticket.description}</p>
            {data.ticket.conversation_id && identity.memberships[0]?.tenantId === tenant && (
              <Link href={'/dashboard/conversations?conversation=' + data.ticket.conversation_id}>
                Read linked conversation
              </Link>
            )}
            <small>Ticket {data.ticket.id}</small>
          </section>
          <section className="panel">
            <h2>Case history</h2>
            {data.updates.length === 0 ? (
              <p>No replies yet.</p>
            ) : (
              data.updates.map((u) => (
                <article key={u.id}>
                  <strong>
                    {u.actor_kind === 'staff' ? 'Platform support' : 'Workspace member'}
                  </strong>{' '}
                  · <time>{new Date(u.created_at).toISOString()}</time>
                  <p>{u.message}</p>
                  <small>{u.status.replaceAll('_', ' ')}</small>
                </article>
              ))
            )}
            {data.hasOlder && (
              <Link href={home + '&ticket=' + q.ticket + '&before=' + data.updates.at(-1)!.id}>
                Older updates
              </Link>
            )}
          </section>
          <section id="guides" className="panel">
            <h2>Case guides</h2>
            <p>Up to 25 recent links. Only current published revisions appear here.</p>
            {!data.guides.length && <p>No current guides linked.</p>}
            {data.guides.map((g) => (
              <p key={g.slug}>
                <Link
                  href={'/dashboard/product-knowledge?slug=' + g.slug + '&revision=' + g.revision}
                >
                  {g.title}
                </Link>{' '}
                · Revision {g.revision}
              </p>
            ))}
            {staffPicker && (
              <>
                <form className="stack" action="/dashboard/support#guides">
                  <input type="hidden" name="tenant" value={tenant} />
                  <input type="hidden" name="ticket" value={q.ticket} />
                  <label>
                    Find published guidance
                    <input name="guides" maxLength={120} defaultValue={term} />
                  </label>
                  <button>Search guides</button>
                </form>
                {!choices ? (
                  <p role="alert">Unable to load guides.</p>
                ) : !choices.articles.length ? (
                  <p>No matching guides.</p>
                ) : (
                  <GuidePicker
                    key={q.ticket + ':' + term + ':' + guidePage}
                    tenant={tenant}
                    ticket={q.ticket}
                    options={choices.articles}
                  />
                )}
                <div className="actions">
                  {guidePage > 1 && <Link href={guideUrl(guidePage - 1)}>Previous guides</Link>}
                  {choices?.hasNext && <Link href={guideUrl(guidePage + 1)}>More guides</Link>}
                </div>
              </>
            )}
          </section>
          <details className="panel">
            <summary>Recent case activity</summary>
            <ol>
              {data.activity.map((a, i) => (
                <li key={i}>
                  <time dateTime={a.created_at}>
                    {new Date(a.created_at).toISOString().slice(0, 19).replace('T', ' ')} UTC
                  </time>{' '}
                  · {a.action.slice(8).replaceAll('_', ' ')}
                </li>
              ))}
            </ol>
            {!data.activity.length && <p>No recorded activity.</p>}
          </details>
          <CaseActions
            tenant={tenant}
            operator={data.operator ?? null}
            staff={identity.isSuperAdmin}
            ticket={data.ticket}
            hasFeedback={data.feedback.length > 0}
          />
          {data.feedback.length > 0 && (
            <section className="panel">
              <h2>Resolution feedback</h2>
              {data.feedback.map((f, i) => (
                <p key={i}>
                  {f.rating}/5 · {f.comment || 'No comment'}
                </p>
              ))}
            </section>
          )}
          {data.ticket.status !== 'closed' && (
            <SupportForm
              key={data.ticket.id + data.ticket.status}
              tenant={tenant}
              ticket={data.ticket.id}
              status={data.ticket.status}
              staff={identity.isSuperAdmin}
            />
          )}
        </>
      ) : (
        <>
          <SupportForm
            tenant={tenant}
            conversation={q.conversation && uuid.test(q.conversation) ? q.conversation : undefined}
          />
          {agents && (
            <AgentPermissions
              key={tenant}
              pending={grants?.ok ? await grants.json() : null}
              tenant={tenant}
              owner={owner}
              staff={identity.isSuperAdmin}
              agents={agents}
              tickets={data.tickets.filter((t) =>
                ['open', 'in_progress', 'waiting_for_customer'].includes(t.status)
              )}
            />
          )}
          {directory && !directory.ok && (
            <p role="alert">Unable to load external agent permissions.</p>
          )}
          <section className="panel">
            <h2>Workspace tickets</h2>
            {!data.tickets.length && <p>No tickets on this page.</p>}
            {data.tickets.map((t) => (
              <p key={t.id}>
                <Link href={home + '&ticket=' + t.id}>{t.subject}</Link> ·{' '}
                {t.status.replaceAll('_', ' ')}
              </p>
            ))}
            <div className="actions">
              {page > 1 && <Link href={home + '&page=' + (page - 1)}>Previous</Link>}
              {data.hasNext && <Link href={home + '&page=' + (page + 1)}>Next</Link>}
            </div>
          </section>
        </>
      )}
    </main>
  );
}
