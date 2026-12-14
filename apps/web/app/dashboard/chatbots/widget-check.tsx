'use client';
import { useState } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';
export default function WidgetCheck({
  tenantId,
  botId,
  origins
}: {
  tenantId: string;
  botId: string;
  origins: string[];
}) {
  const [busy, setBusy] = useState(false),
    [result, setResult] = useState('');
  return (
    <>
      <form
        className="stack"
        id="widget-check"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          const url = String(new FormData(e.currentTarget).get('url'));
          if (!origins.includes(new URL(url).origin)) {
            setResult('Use a saved allowed origin.');
            return;
          }
          setBusy(true);
          setResult('Checking public HTML...');
          try {
            const r = await tenantFetch('/api/tenants/' + tenantId + '/website/verify', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ authorized: true, url, chatbotId: botId })
            });
            if (!r.ok) {
              setResult(
                r.status === 429
                  ? 'Too many checks. Try again later.'
                  : 'Could not inspect this page. Check the public URL, saved origins and assistant status.'
              );
              return;
            }
            const data = await r.json();
            setResult(
              data.found
                ? 'Matching script found. Open the website to confirm the widget loads and responds.'
                : 'No matching script in the initial HTML. Check the snippet, chatbot and API address.'
            );
          } catch {
            setResult('Connection failed. Try again.');
          } finally {
            setBusy(false);
          }
        }}
      >
        <h3>Check widget installation</h3>
        <label>
          Public page on an allowed website
          <input
            type="url"
            name="url"
            pattern="https://.+"
            required
            maxLength={1024}
            onChange={() => setResult('')}
            disabled={busy}
            placeholder={origins[0]}
          />
        </label>
        <p>
          Check only a public HTTPS page you control. This checks the script in the page source
          without executing it.
        </p>
        <button disabled={busy}>Check installation</button>
        <p role="status">{result}</p>
      </form>
      <RuntimeCheck tenantId={tenantId} botId={botId} origins={origins} />
    </>
  );
}
function RuntimeCheck({
  tenantId,
  botId,
  origins
}: {
  tenantId: string;
  botId: string;
  origins: string[];
}) {
  const [pending, setPending] = useState<{ url: string; origin: string; challenge: string } | null>(
    null
  );
  const [busy, setBusy] = useState(false),
    [feedback, setFeedback] = useState('');
  async function check(url: string, challenge?: string) {
    if (busy) return;
    setBusy(true);
    try {
      const target = new URL(url);
      if (
        target.protocol !== 'https:' ||
        target.username ||
        target.password ||
        target.search ||
        target.hash ||
        !origins.includes(target.origin)
      ) {
        setFeedback('Use a saved HTTPS origin without credentials, query or fragment.');
        return;
      }
      const origin = target.origin;
      const res = await tenantFetch(
        '/api/tenants/' + tenantId + '/website/' + (challenge ? 'observation' : 'challenge'),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chatbotId: botId, origin, challenge })
        }
      );
      if (!res.ok) {
        if (res.status === 409) setPending(null);
        setFeedback(
          res.status === 429
            ? 'Too many checks. Wait a minute.'
            : 'Check unavailable or expired. Confirm this assistant and allowed origin, then start again.'
        );
        return;
      }
      const data = await res.json();
      if (challenge) {
        if (data.observedAt) {
          setPending(null);
          setFeedback(
            'Widget startup reported on ' +
              origin +
              ' at ' +
              new Date(data.observedAt).toLocaleString() +
              '. Test a conversation separately.'
          );
        } else
          setFeedback(
            'No report yet. Check the installation, browser console and site security policy, then refresh.'
          );
      } else {
        setPending({ url: target.href, origin, challenge: data.challenge });
        setFeedback(
          'Open your site within five minutes, wait for the widget, then return and refresh.'
        );
      }
    } catch {
      setFeedback('Check the address and connection and try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="stack"
      id="widget-runtime"
      onSubmit={(e) => {
        e.preventDefault();
        void check(String(new FormData(e.currentTarget).get('url')));
      }}
    >
      <h3>Test widget startup</h3>
      <p>
        For sites you control. Sends a one-time code in the page fragment. Replaces any pending
        check for this assistant. A report after greeting load is a diagnostic, not proof of site
        ownership.
      </p>
      <label>
        Installed HTTPS page
        <input
          name="url"
          type="url"
          required
          maxLength={1024}
          disabled={busy || !!pending}
          placeholder={origins[0]}
          onChange={() => setFeedback('')}
        />
      </label>
      {pending ? (
        <div className="actions">
          <a
            href={pending.url + '#rag-check=' + pending.challenge}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open {pending.origin}
          </a>
          <button
            type="button"
            disabled={busy}
            onClick={() => void check(pending.url, pending.challenge)}
          >
            Refresh startup status
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setPending(null);
              setFeedback('');
            }}
          >
            Dismiss
          </button>
        </div>
      ) : (
        <button disabled={busy}>Start browser check</button>
      )}
      <p role="status">{feedback}</p>
    </form>
  );
}
