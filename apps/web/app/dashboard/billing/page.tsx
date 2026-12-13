import PlanComparison from './plan-comparison';
import { PageIntro } from '../page-intro';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

type Billing = {
  checkoutEnabled: boolean;
  checkouts: {
    id: string;
    state: string;
    created_at: string;
    name: string;
    currency: string;
    amount_cents: number;
    invoice_id: string | null;
  }[];
  hasNext: boolean;
  subscription: {
    status: string;
    cancel_at_end: boolean;
    currency: string | null;
    revision: number | null;
    billing_interval: string | null;
    starts_at: string | null;
    ends_at: string | null;
    plan_name: string | null;
    amount_cents: number | null;
    limits: Record<string, unknown> | null;
  } | null;
  notices: { kind: string; target_id: string }[];
  payments: {
    id: string;
    invoice_id: string;
    currency: string | null;
    amount_cents: number;
    created_at: string;
  }[];
  upcoming: {
    name: string;
    starts_at: string;
    amount_cents: number;
    currency: string | null;
  } | null;
  invoices: {
    currency: string | null;
    outstanding_cents: number;
    credit_cents: number;
    overdue: boolean;
    id: string;
    amount_cents: number;
    status: string;
    due_at: string | null;
    paid_at: string | null;
    notes: string | null;
    created_at: string;
  }[];
};

export default async function Billing({
  searchParams
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const page = Number((await searchParams).page ?? 1);
  if (!Number.isInteger(page) || page < 1 || page > 100000)
    return (
      <main className="state">
        Invalid billing history page.{' '}
        <Link href="/dashboard/billing">Return to current billing</Link>
      </main>
    );
  const cookie = (await cookies()).toString();
  const api = process.env.API_BASE_URL;
  const me = await fetch(`${api}/v1/me`, { headers: { cookie }, cache: 'no-store' });
  if (me.status === 401) redirect('/login');
  if (!me.ok) return <main className="state">Unable to load your workspace.</main>;
  const identity = (await me.json()) as { memberships: { tenantId: string }[] };
  const tenantId = identity.memberships[0]?.tenantId;
  if (!tenantId) return <main className="state">No tenant workspace is assigned.</main>;
  const response = await fetch(`${api}/v1/tenants/${tenantId}/billing?page=${page}`, {
    headers: { cookie },
    cache: 'no-store'
  });
  if (!response.ok) return <main className="state">Unable to load billing records.</main>;
  const billing = (await response.json()) as Billing;
  return (
    <main className="page account-ledger">
      <PageIntro
        title="Billing"
        description="Review your subscription, invoice balances and recorded payments."
        section="Account"
        icon="billing"
      />
      <section className="panel">
        {billing.notices.map((n) => (
          <p key={n.kind + n.target_id}>
            {n.kind === 'invoice_overdue'
              ? 'Manual payment overdue for invoice'
              : 'Upcoming renewal for subscription'}{' '}
            {n.target_id}
          </p>
        ))}
        <h2>Current subscription</h2>
        {billing.subscription ? (
          <p>
            {billing.subscription.plan_name ?? 'Manual subscription'} ·{' '}
            {billing.subscription.status} · revision {billing.subscription.revision ?? 'unrecorded'}
            {billing.subscription.billing_interval
              ? ` · ${billing.subscription.billing_interval}`
              : ''}
            {billing.subscription.ends_at && (
              <>
                {' '}
                · {billing.subscription.cancel_at_end ? 'Cancels' : 'Period ends'}{' '}
                {new Date(billing.subscription.ends_at).toLocaleDateString()}
              </>
            )}
          </p>
        ) : (
          <p>
            No subscription has been assigned. Contact your platform administrator for manual
            billing.
          </p>
        )}
      </section>
      <section className="panel">
        {billing.upcoming && (
          <p>
            Next scheduled period · {billing.upcoming.name} ·{' '}
            {new Date(billing.upcoming.starts_at).toLocaleDateString()} ·{' '}
            {billing.upcoming.amount_cents} minor units (
            {billing.upcoming.currency ?? 'currency unrecorded'})
          </p>
        )}
        <h2>Invoices</h2>
        {billing.invoices.length === 0 ? (
          <p>No invoices are recorded.</p>
        ) : (
          <div className="ledger-scroll" role="region" aria-label="Invoice history" tabIndex={0}>
            <table className="money-ledger">
              <thead>
                <tr>
                  <th scope="col">Invoice amount</th>
                  <th scope="col">Balance</th>
                  <th scope="col">Due date</th>
                  <th scope="col">Status</th>
                  <th scope="col">Record</th>
                </tr>
              </thead>
              <tbody>
                {billing.invoices.map((invoice) => (
                  <tr key={invoice.id}>
                    <td data-label="Invoice amount">
                      <strong>{invoice.amount_cents} minor units</strong>
                      <small>{invoice.currency ?? 'Legacy currency unrecorded'}</small>
                    </td>
                    <td data-label="Balance">
                      {invoice.outstanding_cents}
                      <small>Credits {invoice.credit_cents}</small>
                    </td>
                    <td data-label="Due date">
                      {invoice.due_at
                        ? new Date(invoice.due_at).toLocaleDateString()
                        : 'No due date'}
                    </td>
                    <td data-label="Status">
                      <span className="status-tag">
                        {invoice.overdue ? 'Payment overdue' : invoice.status}
                      </span>
                    </td>
                    <td data-label="Record">
                      <a
                        download={'invoice-' + invoice.id + '.json'}
                        href={'/api/tenants/' + tenantId + '/billing/invoices/' + invoice.id}
                      >
                        Download invoice
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="panel">
        <h2>Payment receipts</h2>
        {billing.payments.length === 0 && <p>No recorded payments.</p>}
        {billing.payments.map((p) => (
          <p key={p.id}>
            {new Date(p.created_at).toLocaleDateString()} · {p.amount_cents} minor units (
            {p.currency ?? 'legacy currency unrecorded'}) ·{' '}
            <a
              download={'receipt-' + p.id + '.json'}
              href={'/api/tenants/' + tenantId + '/billing/receipts/' + p.id}
            >
              Download receipt for invoice {p.invoice_id}
            </a>
          </p>
        ))}
      </section>
      <nav aria-label="Billing history pages">
        {page > 1 && <Link href={'?page=' + (page - 1)}>Previous page</Link>}{' '}
        {billing.hasNext && <Link href={'?page=' + (page + 1)}>Next page</Link>}
      </nav>
      {!!billing.checkouts.length && (
        <section className="panel">
          <h2>Checkout history</h2>
          {billing.checkouts.map((row) => (
            <article key={row.id}>
              <strong>{row.name}</strong> · {row.currency} {row.amount_cents} minor units ·{' '}
              {row.state}
              <p>
                {new Date(row.created_at).toISOString()}{' '}
                {row.invoice_id ? ' · Invoice ' + row.invoice_id : ''}
              </p>
              {row.state === 'review' && (
                <p>Contact support with reference {row.id}. Do not pay again.</p>
              )}
            </article>
          ))}
        </section>
      )}
      <PlanComparison
        enabled={billing.checkoutEnabled}
        tenant={tenantId}
        currency={billing.subscription?.currency ?? null}
      />
    </main>
  );
}
