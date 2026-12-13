'use client';
import { useState } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';
type Result = {
  decision: string;
  currentFits: boolean;
  recommendation: { name: string } | null;
  offers: {
    id: string;
    revision: number;
    shortfalls: string[];
    name: string;
    amount_cents: number;
    currency: string;
    billing_interval: string;
    fits: boolean;
  }[];
};
export default function PlanComparison({
  enabled,
  tenant,
  currency
}: {
  enabled: boolean;
  tenant: string;
  currency: string | null;
}) {
  async function checkout(offer: Result['offers'][number]) {
    if (
      busy ||
      !window.confirm(
        'Open secure checkout for one ' +
          offer.billing_interval +
          ' term of ' +
          offer.name +
          ' at ' +
          offer.currency +
          ' ' +
          offer.amount_cents +
          ' minor units?'
      )
    )
      return;
    setBusy(true);
    setError('');
    try {
      const response = await tenantFetch('/api/tenants/' + tenant + '/billing/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          commandId: crypto.randomUUID(),
          planId: offer.id,
          revision: offer.revision
        })
      });
      const data = await response.json();
      if (response.ok && data.url && new URL(data.url).protocol === 'https:') {
        window.location.assign(data.url);
        return;
      }
      setError(
        data.error === 'OFFER_CHANGED'
          ? 'Pricing changed. Compare plans again.'
          : 'Check checkout history before trying again. Contact support if the payment is unresolved.'
      );
    } catch {
      setError('Checkout confirmation unavailable. Reload billing to check your status.');
    } finally {
      setBusy(false);
    }
  }
  const [result, setResult] = useState<Result | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  return (
    <details className="panel">
      <summary>Compare plan capacity and pricing</summary>
      <p>
        Compare current capacity and recorded provider usage over the last month or year. Enter any
        higher capacity you expect to need.
      </p>
      <form
        className="stack"
        onChange={() => setResult(null)}
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setBusy(true);
          setError('');
          setResult(null);
          const params = new URLSearchParams();
          for (const [k, v] of new FormData(e.currentTarget)) {
            if (typeof v === 'string' && v) params.set(k, k === 'currency' ? v.toUpperCase() : v);
          }
          try {
            const r = await tenantFetch('/api/tenants/' + tenant + '/plan-comparison?' + params);
            if (r.ok) setResult(await r.json());
            else setError('Plan comparison unavailable. Check the inputs and try again.');
          } catch {
            setError('Unable to reach billing.');
          } finally {
            setBusy(false);
          }
        }}
      >
        <fieldset disabled={busy}>
          <label>
            Currency code
            <input
              name="currency"
              defaultValue={currency ?? ''}
              minLength={3}
              maxLength={3}
              pattern="[A-Za-z]{3}"
              required
              placeholder="USD"
            />
          </label>
          <label>
            Billing interval
            <select name="interval">
              <option value="monthly">Monthly</option>
              <option value="yearly">Yearly</option>
            </select>
          </label>
          {(
            [
              ['chatbots', 'Chatbots'],
              ['documents', 'Documents'],
              ['storageBytes', 'Storage bytes'],
              ['requests', 'Provider requests'],
              ['tokens', 'Provider tokens']
            ] as const
          ).map(([key, label]) => (
            <label key={key}>
              {label}
              <input type="number" name={key} min="0" max="999999999999999" step="1" />
            </label>
          ))}
          <button>Compare plans</button>
        </fieldset>
      </form>
      {error && <p role="alert">{error}</p>}
      {result && (
        <div role="status">
          <p>
            {result.decision === 'keep_current'
              ? 'Your current plan meets your requirements.'
              : result.recommendation
                ? 'Lowest eligible listed price: ' + result.recommendation.name
                : 'No comparable plan meets these requirements.'}
          </p>
          {result.currentFits && result.decision !== 'keep_current' && (
            <p>Your current plan also meets these requirements.</p>
          )}
          <ul>
            {result.offers.map((o) => (
              <li key={o.id}>
                {o.name} · {o.currency} {o.amount_cents} minor units · {o.billing_interval} ·{' '}
                {o.fits
                  ? 'Meets requirements'
                  : 'Below required capacity for ' + o.shortfalls.join(', ')}
                {enabled && o.fits && o.amount_cents > 0 && (
                  <button disabled={busy} type="button" onClick={() => void checkout(o)}>
                    Continue to checkout
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </details>
  );
}
