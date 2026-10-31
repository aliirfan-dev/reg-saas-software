import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
type Detail = {
  name: string;
  slug: string;
  status: string;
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
      <p className="eyebrow">TENANT DETAIL</p>
      <h1>{t.name}</h1>
      <p className="sub">
        {t.slug} · {t.status.replace('_', ' ')}
      </p>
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
