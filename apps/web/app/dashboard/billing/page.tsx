import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

type Billing = {
  subscription: {
    status: string;
    billing_interval: string | null;
    starts_at: string | null;
    ends_at: string | null;
    plan_name: string | null;
    amount_cents: number | null;
    limits: Record<string, unknown> | null;
  } | null;
  invoices: {
    id: string;
    amount_cents: number;
    status: string;
    due_at: string | null;
    paid_at: string | null;
    notes: string | null;
    created_at: string;
  }[];
};

export default async function Billing() {
  const cookie = (await cookies()).toString();
  const api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to load your workspace.</main>;
  const identity = (await me.json()) as { memberships: { tenantId: string }[] };
  const tenantId = identity.memberships[0]?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const response = await fetch(`${api}/v1/tenants/${tenantId}/billing`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (!response.ok) return <main className="state">Unable to load billing records.</main>;
  const billing = (await response.json()) as Billing;
  return (
    <main className="page">
      <p className="eyebrow">CLIENT WORKSPACE</p>
      <h1>Billing</h1>
      <section className="panel">
        <h2>Current subscription</h2>
        {billing.subscription ? (
          <p>
            {billing.subscription.plan_name ?? 'Manual subscription'} ·{' '}
            {billing.subscription.status}
            {billing.subscription.billing_interval
              ? ` · ${billing.subscription.billing_interval}`
              : ''}
          </p>
        ) : (
          <p>
            No subscription has been assigned. Contact your platform administrator for manual
            billing.
          </p>
        )}
      </section>
      <section className="panel">
        <h2>Invoices</h2>
        {billing.invoices.length === 0 ? (
          <p>No invoices are recorded.</p>
        ) : (
          <div className="table">
            {billing.invoices.map((invoice) => (
              <div key={invoice.id}>
                <span>
                  <b>{(invoice.amount_cents / 100).toFixed(2)}</b>
                  <small>
                    {invoice.due_at
                      ? `Due ${new Date(invoice.due_at).toLocaleDateString()}`
                      : 'No due date'}
                  </small>
                </span>
                <small>{invoice.status}</small>
              </div>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
