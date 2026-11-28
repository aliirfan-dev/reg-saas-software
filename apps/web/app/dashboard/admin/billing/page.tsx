import Link from 'next/link';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import BillingForm from './form';

type Plan = {
  id: string;
  name: string;
  amount_cents: number;
  billing_interval: string;
  is_active: boolean;
  limits: Record<string, number>;
};
type History = {
  tenant: { name: string };
  subscriptions: {
    id: string;
    plan_name: string;
    billing_interval: string;
    status: string;
    starts_at: string;
    ends_at: string;
  }[];
  invoices: { id: string; amount_cents: number; status: string; due_at: string | null }[];
  payments: {
    id: string;
    invoice_id: string;
    reference: string | null;
    amount_cents: number;
    created_at: string;
  }[];
  hasNext: boolean;
};
const date = (v: string | null) => (v ? new Date(v).toLocaleDateString() : '—');
function PlanFields({ plan }: { plan?: Plan }) {
  return (
    <>
      <label>
        Name
        <input required name="name" maxLength={120} defaultValue={plan?.name} />
      </label>
      <label>
        Price in cents
        <input
          name="amountCents"
          type="number"
          required
          min="0"
          defaultValue={plan?.amount_cents}
        />
      </label>
      <label>
        Period
        <select name="billingInterval" defaultValue={plan?.billing_interval}>
          <option value="monthly">Monthly</option>
          <option value="yearly">Yearly</option>
        </select>
      </label>
      {Object.entries({
        chatbots: 'Chatbots',
        documents: 'Documents',
        storageBytes: 'Storage bytes',
        requests: 'Requests',
        tokens: 'Tokens'
      }).map(([key, name]) => (
        <label key={key}>
          {name} limit (optional)
          <input type="number" min="0" name={'limit-' + key} defaultValue={plan?.limits?.[key]} />
        </label>
      ))}
    </>
  );
}
export default async function Billing({
  searchParams
}: {
  searchParams: Promise<{ tenant?: string; page?: string }>;
}) {
  const { tenant, page = '1' } = await searchParams;
  const cookie = (await cookies()).toString();
  const read = (path: string) =>
    fetch(process.env.API_BASE_URL + '/v1/admin/' + path, {
      headers: { cookie },
      cache: 'no-store'
    });
  const response = await read('plans');
  if (response.status === 401) redirect('/login');
  if (!response.ok)
    return (
      <main className="state">
        {response.status === 403 ? 'Super Admin access required.' : 'Unable to load billing.'}
      </main>
    );
  const plans: Plan[] = await response.json();
  let history: History | null = null;
  if (tenant) {
    const r = await read(
      'tenants/' + encodeURIComponent(tenant) + '/billing?page=' + encodeURIComponent(page)
    );
    if (!r.ok)
      return (
        <main className="state">
          Tenant billing unavailable. <Link href="/dashboard/clients">Choose a client</Link>
        </main>
      );
    history = await r.json();
  }
  const base = 'tenants/' + tenant;
  return (
    <main className="page">
      <Link href="/dashboard">← Overview</Link>
      <h1>Manual billing</h1>
      <Link href="/dashboard/clients">
        Choose a client for subscriptions, invoices and payments
      </Link>
      <section className="panel">
        <h2>Plans</h2>
        <details>
          <summary>Create plan</summary>
          <BillingForm path="plans" label="Create plan">
            <PlanFields />
          </BillingForm>
        </details>
        {plans.map((p) => (
          <details key={p.id}>
            <summary>
              {p.name} · {p.billing_interval} · {p.amount_cents} cents ·{' '}
              {p.is_active ? 'Active' : 'Inactive'}
            </summary>
            <BillingForm path={'plans/' + p.id} method="PATCH" label="Save plan">
              <PlanFields plan={p} />
              <label>
                Status
                <select name="isActive" defaultValue={String(p.is_active)}>
                  <option value="true">Active</option>
                  <option value="false">Inactive</option>
                </select>
              </label>
            </BillingForm>
          </details>
        ))}
      </section>
      {history && (
        <>
          <h2>{history.tenant.name}</h2>
          <section className="panel">
            <h3>Subscriptions</h3>
            <BillingForm path={base + '/subscription'} label="Assign plan">
              <label>
                Plan
                <select name="planId" required defaultValue="">
                  <option value="">Select a plan</option>
                  {plans
                    .filter((p) => p.is_active)
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} · {p.billing_interval}
                      </option>
                    ))}
                </select>
              </label>
            </BillingForm>
            {history.subscriptions.map((s) => (
              <p key={s.id}>
                {s.plan_name} · {s.billing_interval} · {s.status} · {date(s.starts_at)} –{' '}
                {date(s.ends_at)}
              </p>
            ))}
            {!history.subscriptions.length && <p>No subscriptions on this page.</p>}
          </section>
          <section className="panel">
            <h3>Invoices</h3>
            <BillingForm path={base + '/invoices'} label="Create invoice">
              <label>
                Amount in cents
                <input type="number" required min="1" name="amountCents" />
              </label>
              <label>
                Due date
                <input type="date" name="dueAt" required />
              </label>
              <label>
                Notes
                <input name="notes" maxLength={2000} />
              </label>
            </BillingForm>
            {history.invoices.map((i) => (
              <article key={i.id}>
                <p>
                  {i.id} · {i.amount_cents} cents · {i.status} · due {date(i.due_at)}
                </p>
                {i.status === 'open' && (
                  <BillingForm
                    path={base + '/invoices/' + i.id + '/payments'}
                    label="Record full payment"
                    confirmPayment
                  >
                    <input type="hidden" name="amountCents" value={i.amount_cents} />
                    <label>
                      Payment reference
                      <input name="reference" maxLength={250} />
                    </label>
                  </BillingForm>
                )}
              </article>
            ))}
            {!history.invoices.length && <p>No invoices on this page.</p>}
          </section>
          <section className="panel">
            <h3>Payment history</h3>
            {history.payments.map((p) => (
              <p key={p.id}>
                {date(p.created_at)} · {p.amount_cents} cents · invoice {p.invoice_id} ·{' '}
                {p.reference || 'No reference'}
              </p>
            ))}
            {!history.payments.length && <p>No payments on this page.</p>}
          </section>
          <nav>
            {Number(page) > 1 && (
              <Link href={'?tenant=' + tenant + '&page=' + (Number(page) - 1)}>
                Previous history page{' '}
              </Link>
            )}
            {history.hasNext && (
              <Link href={'?tenant=' + tenant + '&page=' + (Number(page) + 1)}>
                Next history page
              </Link>
            )}
          </nav>
        </>
      )}
    </main>
  );
}
