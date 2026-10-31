import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
type Tenant = { id: string; name: string; slug: string; status: string };
export default async function Clients() {
  const cookie = (await cookies()).toString();
  const r = await fetch(`${process.env.API_BASE_URL}/v1/admin/tenants`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (r.status === 401) redirect('/login');
  if (r.status === 403)
    return <main className="state">This area is restricted to Super Admins.</main>;
  if (!r.ok) return <main className="state">Unable to load clients.</main>;
  const tenants = (await r.json()) as Tenant[];
  return (
    <main className="page">
      <Link href="/dashboard" className="back">
        ← Overview
      </Link>
      <p className="eyebrow">SUPER ADMIN</p>
      <h1>Clients</h1>
      {tenants.length === 0 ? (
        <section className="panel">No tenants exist yet.</section>
      ) : (
        <div className="table">
          {tenants.map((t) => (
            <Link href={`/dashboard/clients/${t.id}`} key={t.id}>
              <span>
                {t.name}
                <small>{t.slug}</small>
              </span>
              <b>{t.status.replace('_', ' ')}</b>
              <em>View →</em>
            </Link>
          ))}
        </div>
      )}
    </main>
  );
}
