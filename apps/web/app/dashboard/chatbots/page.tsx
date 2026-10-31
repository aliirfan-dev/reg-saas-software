import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
export default async function Chatbots() {
  const cookie = (await cookies()).toString(),
    api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  const user = (await me.json()) as { memberships: { tenantId: string }[] };
  const tenantId = user.memberships[0]?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const r = await fetch(`${api}/v1/tenants/${tenantId}/chatbots`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (!r.ok) return <main className="state">Unable to load chatbots.</main>;
  const bots = (await r.json()) as {
    id: string;
    name: string;
    language: string;
    response_style: string;
    is_active: boolean;
  }[];
  return (
    <main className="page">
      <p className="eyebrow">CLIENT WORKSPACE</p>
      <h1>Chatbots</h1>
      {bots.length === 0 ? (
        <section className="panel">
          <h2>No chatbots yet</h2>
          <p>
            Chatbot configuration is ready; create APIs are available to authorized tenant members.
          </p>
        </section>
      ) : (
        <div className="table">
          {bots.map((b) => (
            <div key={b.id}>
              <span>
                {b.name}
                <small>
                  {b.language} · {b.response_style}
                </small>
              </span>
              <b>{b.is_active ? 'Active' : 'Disabled'}</b>
            </div>
          ))}
        </div>
      )}
    </main>
  );
}
