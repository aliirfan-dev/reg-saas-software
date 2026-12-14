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
  );
}
