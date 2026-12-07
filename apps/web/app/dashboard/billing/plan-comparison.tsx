'use client';
import { useState } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';
type Result = {
  decision: string;
  currentFits: boolean;
  recommendation: { name: string } | null;
  offers: {
    id: string;
    name: string;
    amount_cents: number;
    currency: string;
    billing_interval: string;
    fits: boolean;
  }[];
};
export default function PlanComparison({
  tenant,
  currency
}: {
  tenant: string;
  currency: string | null;
}) {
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
                {o.fits ? 'Meets requirements' : 'Below required capacity'}
              </li>
            ))}
          </ul>
        </div>
      )}
    </details>
  );
}
