import { PageIntro } from '../page-intro';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';

type Conversation = {
  id: string;
  chatbot_id: string;
  chatbot_name: string;
  created_at: string;
  message_count: string;
  last_message_at: string | null;
};
type Message = { id: string; role: string; content: string; created_at: string };
type Detail = { id: string; chatbot_name: string; created_at: string; messages: Message[] };

export default async function Conversations({
  searchParams
}: {
  searchParams: Promise<{ q?: string; conversation?: string }>;
}) {
  const params = await searchParams;
  const cookie = (await cookies()).toString();
  const api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to load your workspace.</main>;
  const identity = (await me.json()) as { memberships: { tenantId: string }[] };
  const tenantId = identity.memberships[0]?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const term = params.q?.trim() ?? '';
  const listResponse = await fetch(
    `${api}/v1/tenants/${tenantId}/conversations?${new URLSearchParams({ q: term })}`,
    { headers: { cookie }, cache: 'no-store' }
  );
  if (!listResponse.ok) return <main className="state">Unable to load conversations.</main>;
  const conversations = (await listResponse.json()) as Conversation[];
  let selected: Detail | null = null;
  if (params.conversation) {
    const detail = await fetch(
      `${api}/v1/tenants/${tenantId}/conversations/${params.conversation}`,
      {
        headers: { cookie },
        cache: 'no-store'
      }
    );
    if (detail.ok) selected = (await detail.json()) as Detail;
  }
  return (
    <main className="page">
      <PageIntro
        title="Conversations"
        description="Search message history and review an exchange in context."
        section="Inbox"
        icon="conversations"
      />
      <form className="botform" action="/dashboard/conversations">
        <label>
          Search messages
          <input name="q" defaultValue={term} placeholder="Search conversation messages" />
        </label>
        <button>Search</button>
      </form>
      {conversations.length === 0 ? (
        <section className="panel">
          <h2>No conversations found</h2>
          <p>Public widget conversations appear here after a visitor sends a message.</p>
        </section>
      ) : (
        <div className="table conversation-index">
          {conversations.map((item) => (
            <Link
              key={item.id}
              href={`/dashboard/conversations?${new URLSearchParams({
                ...(term ? { q: term } : {}),
                conversation: item.id
              })}`}
            >
              <span>
                <b>{item.chatbot_name}</b>
                <small>
                  {item.message_count} messages ·{' '}
                  {new Date(item.last_message_at ?? item.created_at).toLocaleString()}
                </small>
              </span>
              <small>View</small>
            </Link>
          ))}
        </div>
      )}
      {params.conversation && !selected && (
        <p role="alert" className="notice">
          This conversation could not be opened. Select another conversation or try again.
        </p>
      )}
      {selected && (
        <section className="panel conversation-detail">
          <p className="eyebrow">{selected.chatbot_name}</p>
          <h2>Message history</h2>
          <Link href={'/dashboard/support?tenant=' + tenantId + '&conversation=' + selected.id}>
            Open a support case for this conversation
          </Link>
          {selected.messages.map((message) => (
            <article className={`message ${message.role}`} key={message.id}>
              <b>{message.role === 'assistant' ? 'Assistant' : 'Visitor'}</b>
              <p>{message.content}</p>
            </article>
          ))}
        </section>
      )}
    </main>
  );
}
