import { PageIntro } from '../../page-intro';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import InvoiceLines from './invoice-lines';
import BillingForm from './form';

type Plan = {
  id: string;
  name: string;
  currency: string | null;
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
    renew_manually_billed: boolean;
    cancel_at_end: boolean;
    revision: number;
    currency: string | null;
    starts_at: string;
    ends_at: string;
  }[];
  invoices: {
    id: string;
    amount_cents: number;
    status: string;
    currency: string | null;
    outstanding_cents: number;
    overdue: boolean;
    due_at: string | null;
  }[];
  issues: { id: string; invoice_id: string; reason: string }[];
  credits: {
    id: string;
    invoice_id: string;
    amount_cents: number;
    currency: string | null;
    reason: string;
  }[];
  payments: {
    currency: string | null;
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
        Price in integer minor units
        <input
          name="amountCents"
          type="number"
          required
          min="0"
          max="2147483647"
          defaultValue={plan?.amount_cents}
        />
      </label>
      <label>
        Currency code
        <input
          name="currency"
          required
          pattern="[A-Z]{3}"
          maxLength={3}
          defaultValue={plan?.currency ?? ''}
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
      <PageIntro
        title="Manual billing"
        description="Manage plan terms, client subscriptions and manual payment records."
        section="Administration"
        icon="billing"
        scene="subscriptions"
      />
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
              {p.name} · {p.billing_interval} · {p.amount_cents} minor units (
              {p.currency ?? 'currency unrecorded'}) · {p.is_active ? 'Active' : 'Inactive'}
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
              <label>
                Start date (UTC, optional)
                <input type="date" name="startsAt" />
              </label>
              <label>
                End date (UTC, optional)
                <input type="date" name="endsAt" />
              </label>
            </BillingForm>
            {history.subscriptions.map((s) => (
              <article key={s.id}>
                <p>
                  {s.plan_name} · revision {s.revision} · {s.status} · {date(s.starts_at)} –{' '}
                  {date(s.ends_at)} {s.cancel_at_end && '· Cancels at period end'}
                </p>
                <BillingForm
                  path={base + '/subscriptions/' + s.id + '/lifecycle'}
                  label="Apply subscription action"
                >
                  <label>
                    Action
                    <select required name="action" defaultValue="">
                      <option value="">Select action</option>
                      <option value="suspend">Suspend service</option>
                      <option value="resume">Resume eligible service</option>
                      <option value="cancel-at-end">Cancel at period end</option>
                      <option value="cancel-now">Cancel immediately</option>
                    </select>
                  </label>
                </BillingForm>
                {s.currency && !s.cancel_at_end && s.status === 'active' && (
                  <BillingForm
                    path={base + '/subscriptions/' + s.id + '/lifecycle'}
                    label={
                      s.renew_manually_billed
                        ? 'Disable scheduled invoicing'
                        : 'Enable scheduled invoicing'
                    }
                  >
                    <input
                      type="hidden"
                      name="action"
                      value={
                        s.renew_manually_billed
                          ? 'disable-renewal-invoicing'
                          : 'enable-renewal-invoicing'
                      }
                    />
                    {!s.renew_manually_billed && (
                      <label>
                        Grace days per unpaid renewal
                        <input
                          type="number"
                          min="0"
                          max="366"
                          required
                          defaultValue="0"
                          name="graceDays"
                        />
                      </label>
                    )}
                  </BillingForm>
                )}
                {s.currency && !s.cancel_at_end && ['active', 'expired'].includes(s.status) && (
                  <BillingForm
                    path={base + '/subscriptions/' + s.id + '/lifecycle'}
                    label="Issue renewal invoice"
                  >
                    <input type="hidden" name="action" value="renew" />
                    <label>
                      Unpaid grace days
                      <input
                        type="number"
                        name="graceDays"
                        min="0"
                        max="366"
                        required
                        defaultValue="0"
                      />
                    </label>
                  </BillingForm>
                )}
              </article>
            ))}
            {!history.subscriptions.length && <p>No subscriptions on this page.</p>}
          </section>
          <section className="panel">
            <h3>Invoices</h3>
            <BillingForm path={base + '/invoices'} label="Create invoice">
              <label>
                Subscription (optional)
                <input
                  name="subscriptionId"
                  list="invoice-subscriptions"
                  placeholder="Subscription ID"
                />
                <datalist id="invoice-subscriptions">
                  {history.subscriptions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.plan_name} · {s.currency ?? 'legacy'}
                    </option>
                  ))}
                </datalist>
              </label>
              <InvoiceLines />
              <label>
                Currency code
                <input name="currency" pattern="[A-Z]{3}" required maxLength={3} />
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
                  {i.id} · {i.amount_cents} minor units ({i.currency ?? 'currency unrecorded'}) ·
                  outstanding {i.outstanding_cents} · {i.overdue ? 'overdue' : i.status} · due{' '}
                  {date(i.due_at)}
                </p>
                {i.status === 'open' && (
                  <BillingForm
                    path={base + '/invoices/' + i.id + '/payments'}
                    label="Record received payment"
                    confirmPayment
                  >
                    <label>
                      Received minor units
                      <input
                        type="number"
                        required
                        min={i.currency ? 1 : i.outstanding_cents}
                        max={i.outstanding_cents}
                        name="amountCents"
                        defaultValue={i.outstanding_cents}
                      />
                    </label>
                    <label>
                      Payment reference
                      <input name="reference" required={Boolean(i.currency)} maxLength={250} />
                    </label>
                  </BillingForm>
                )}
                {i.status === 'open' && (
                  <BillingForm
                    path={base + '/invoices/' + i.id + '/issues'}
                    label="Record payment issue"
                  >
                    <label>
                      Outcome
                      <select required name="reason" defaultValue="">
                        <option value="">Select outcome</option>
                        <option value="not_received">Payment not received</option>
                        <option value="bank_rejected">Transfer rejected</option>
                      </select>
                    </label>
                  </BillingForm>
                )}
                {i.currency && i.status === 'open' && (
                  <BillingForm
                    path={base + '/invoices/' + i.id + '/credits'}
                    label="Issue credit note"
                  >
                    <label>
                      Credit in minor units
                      <input
                        type="number"
                        min="1"
                        max={i.outstanding_cents}
                        required
                        name="amountCents"
                      />
                    </label>
                    <label>
                      Reason
                      <input required name="reference" maxLength={250} />
                    </label>
                  </BillingForm>
                )}
              </article>
            ))}
            {!history.invoices.length && <p>No invoices on this page.</p>}
          </section>
          <section className="panel">
            <h3>Payment issues</h3>
            {history.issues.map((issue) => (
              <p key={issue.id}>
                {issue.reason === 'not_received' ? 'Payment not received' : 'Transfer rejected'} ·
                invoice {issue.invoice_id}
              </p>
            ))}
            {!history.issues.length && <p>No payment issues on this page.</p>}
            <h3>Credit notes</h3>
            {history.credits.map((cr) => (
              <p key={cr.id}>
                {cr.amount_cents} minor units ({cr.currency}) · invoice {cr.invoice_id} ·{' '}
                {cr.reason}
              </p>
            ))}
            {!history.credits.length && <p>No credit notes on this page.</p>}
            <h3>Payment history</h3>
            {history.payments.map((p) => (
              <p key={p.id}>
                {date(p.created_at)} · {p.amount_cents} minor units (
                {p.currency ?? 'currency unrecorded'}) · invoice {p.invoice_id} ·{' '}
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
