'use client';
import { useState } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';
type Data = {
  events: string[];
  subscriptions: {
    id: string;
    endpoint: string;
    enabled: boolean;
    key_version: number;
    event_type: string;
  }[];
  deliveries: {
    id: string;
    subscription_id: string;
    created_at: string;
    state: string;
    attempts: number;
    last_status: number | null;
  }[];
};
export default function Manager({ path, initial }: { path: string; initial: Data }) {
  const [data, setData] = useState(initial),
    [busy, setBusy] = useState(false),
    [key, setKey] = useState(''),
    [message, setMessage] = useState(''),
    [error, setError] = useState('');
  async function run(action = '', input?: unknown) {
    if (busy) return;
    if (
      (action === 'rotate' || action === 'disable' || action === 'replay') &&
      !confirm(
        action === 'rotate'
          ? 'Replace the signing key immediately?'
          : action === 'disable'
            ? 'Pause delivery and stop collecting new events?'
            : 'Retry this failed delivery?'
      )
    )
      return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      if (action) {
        const r = await tenantFetch(path + '/' + action, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input)
        });
        if (!r.ok)
          throw new Error(
            r.status === 409
              ? 'Already subscribed or subscription limit reached.'
              : r.status === 400
                ? 'Use a public HTTPS address without credentials, query or fragment.'
                : 'Change rejected. Check your permissions and refresh.'
          );
        const result = await r.json();
        setKey(result.signingKey ?? '');
        setMessage('Change saved.');
      }
      const r = await tenantFetch(path, { cache: 'no-store' });
      if (!r.ok) throw new Error('Unable to refresh deliveries.');
      setData(await r.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error. Refresh before retrying.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <section className="panel">
        <h2>Subscribe an endpoint</h2>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void run('subscribe', Object.fromEntries(new FormData(e.currentTarget)));
          }}
        >
          <label>
            Public HTTPS endpoint
            <input
              type="url"
              required
              name="endpoint"
              maxLength={1024}
              placeholder="https://example.com/events"
            />
          </label>
          <label>
            Event
            <select name="event">
              {data.events.map((event) => (
                <option key={event}>{event}</option>
              ))}
            </select>
          </label>
          <button disabled={busy || !!key}>Subscribe</button>
        </form>
        <p role="status">{busy ? 'Updating…' : message}</p>
        {error && <p role="alert">{error}</p>}
        {key && (
          <div>
            <label>
              One-time signing key · save securely before closing
              <input type="password" readOnly value={key} autoComplete="off" />
            </label>
            <button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(key);
                  setMessage('Signing key copied.');
                } catch {
                  setError('Clipboard unavailable. Select and copy the field manually.');
                }
              }}
            >
              Copy key
            </button>
            <button onClick={() => setKey('')}>Dismiss key</button>
          </div>
        )}
      </section>
      <section className="panel" style={{ overflowWrap: 'anywhere' }}>
        <h2>Subscriptions</h2>
        {!data.subscriptions.length && <p>No endpoints configured.</p>}
        {data.subscriptions.map((s) => (
          <article key={s.id}>
            <h3>
              {s.event_type} · {s.enabled ? 'Enabled' : 'Paused'}
            </h3>
            <p>{s.endpoint}</p>
            <p>
              {s.id} · Key version {s.key_version}
            </p>
            <div className="actions">
              <button
                disabled={busy || !!key}
                onClick={() => run(s.enabled ? 'disable' : 'enable', { id: s.id })}
              >
                {s.enabled ? 'Pause' : 'Enable'}
              </button>
              <button disabled={busy || !!key} onClick={() => run('rotate', { id: s.id })}>
                Rotate key
              </button>
            </div>
          </article>
        ))}
      </section>
      <section className="panel" style={{ overflowWrap: 'anywhere' }}>
        <h2>Latest 100 deliveries</h2>
        <button disabled={busy} onClick={() => run()}>
          Refresh
        </button>
        {!data.deliveries.length && <p>New matching events will appear here.</p>}
        {data.deliveries.map((d) => (
          <article key={d.id}>
            <h3>
              {d.state} · {data.subscriptions.find((s) => s.id === d.subscription_id)?.event_type}
            </h3>
            <p>{data.subscriptions.find((s) => s.id === d.subscription_id)?.endpoint}</p>
            <p>
              {d.created_at} · {d.id}
            </p>
            <p>
              Attempts {d.attempts} ·{' '}
              {d.last_status
                ? 'HTTP ' + d.last_status
                : d.attempts
                  ? 'No HTTP response'
                  : 'Waiting'}
            </p>
            {d.state === 'dead' && (
              <button disabled={busy || !!key} onClick={() => run('replay', { id: d.id })}>
                Replay delivery
              </button>
            )}
          </article>
        ))}
      </section>
    </>
  );
}
