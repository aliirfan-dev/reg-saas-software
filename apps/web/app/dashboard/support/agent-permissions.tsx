'use client';
import { useState, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { tenantFetch } from '../../../lib/tenant-fetch';
type Agent = { id: string; name: string; scope: string; revoked_at: string | null };
const permissions = new Map([
  ['account:read', 'Account status, subscription and workspace counts'],
  ['billing:read', 'Invoice IDs, amounts, payments, credits, balances and dates'],
  ['tickets:read', 'Ticket IDs, categories, routing, priority, status and dates'],
  [
    'health:read',
    'Usage trends, failures, chatbot and ticket counts, ratings and subscription status'
  ]
]);
export default function AgentPermissions({
  pending,
  tenant,
  staff,
  owner,
  agents
}: {
  tenant: string;
  staff: boolean;
  owner: boolean;
  agents: Agent[];
  pending:
    { id: string; name: string; purpose: string; expires_at: string; agent_id: string }[] | null;
}) {
  const [secret, setSecret] = useState(''),
    [notice, setNotice] = useState(''),
    [grantId, setGrantId] = useState(''),
    [busy, setBusy] = useState(false);
  const active = useRef(false),
    router = useRouter();
  async function send(op: string, payload: Record<string, unknown>) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setSecret('');
    setNotice('');
    try {
      const r = await tenantFetch('/api/tenants/' + tenant + '/support-access/' + op, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!r.ok) {
        setNotice(
          r.status === 404
            ? 'Access is no longer available. Refresh the list.'
            : 'Request declined. Check your permissions and retry.'
        );
        router.refresh();
        return;
      }
      const data = await r.json();
      if (op === 'agents') {
        setSecret(data.credential);
        setNotice(
          'Credential created. Transfer it directly to the agent administrator’s secret store.'
        );
      } else if (op === 'grant') {
        setSecret(data.verificationToken);
        setGrantId(data.grantId);
        setNotice(
          'One ' +
            payload.purpose +
            ' request authorized. Expires ' +
            new Date(data.expiresAt).toLocaleTimeString() +
            '. Send only through the trusted integration channel.'
        );
      } else {
        setNotice('Access revoked.');
        if (op === 'revoke-grant') setGrantId('');
      }
      router.refresh();
    } catch {
      setNotice(
        'Confirmation unavailable. Check the agent list before creating another credential.'
      );
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
  return (
    <details className="panel">
      <summary>External support agent access</summary>
      <p>
        Each customer read requires a five-minute, single-use owner grant for one permission.
        Invoice and ticket requests return up to 20 records per grant. Never paste grants into a
        chat.
      </p>
      {staff && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void send('agents', {
              name: new FormData(e.currentTarget).get('name'),
              scope: new FormData(e.currentTarget).get('scope')
            });
          }}
        >
          <label>
            Agent name
            <input name="name" required maxLength={100} />
          </label>
          <label>
            Permission
            <select name="scope">
              {Array.from(permissions, ([scope, label]) => (
                <option key={scope} value={scope}>
                  {label}
                </option>
              ))}
              <option value="knowledge:read">Published product knowledge</option>
            </select>
          </label>
          <button disabled={busy}>Issue credential</button>
        </form>
      )}
      {!agents.length && <p>No agents registered for this workspace.</p>}
      {agents.map((a) => (
        <article key={a.id}>
          <strong>{a.name}</strong> · {a.revoked_at ? 'Revoked' : a.scope}
          <p>
            Agent ID · <code style={{ overflowWrap: 'anywhere' }}>{a.id}</code>
          </p>
          {!a.revoked_at && <p>{permissions.get(a.scope) ?? 'Published product knowledge only'}</p>}
          {!a.revoked_at && (
            <div className="actions">
              {owner && permissions.has(a.scope) && (
                <button
                  disabled={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        'Allow ' + a.name + ' (' + a.id + ') one read? ' + permissions.get(a.scope)
                      )
                    )
                      void send('grant', { agentId: a.id, consent: true, purpose: a.scope });
                  }}
                >
                  Authorize one read
                </button>
              )}
              {staff && (
                <button
                  disabled={busy}
                  className="secondary"
                  onClick={() => {
                    if (window.confirm('Revoke this agent and its outstanding access?'))
                      void send('revoke-agent', { agentId: a.id });
                  }}
                >
                  Revoke agent
                </button>
              )}
            </div>
          )}
        </article>
      ))}
      <p role="status">{notice}</p>
      {secret && (
        <label>
          One-time display
          <input
            readOnly
            type="password"
            autoComplete="off"
            value={secret}
            onFocus={(e) => e.currentTarget.select()}
          />
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(secret);
                setNotice('Copied. Deliver only through the trusted integration channel.');
              } catch {
                setNotice('Clipboard unavailable in this browser.');
              }
            }}
          >
            Copy credential or grant
          </button>
          <button type="button" onClick={() => setSecret('')}>
            Hide and discard
          </button>
        </label>
      )}
      {owner && (
        <section className="stack">
          <h3>Pending grants you issued</h3>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => router.refresh()}
          >
            Refresh access
          </button>
          {!pending ? (
            <p role="alert">Unable to load grants.</p>
          ) : !pending.length ? (
            <p>No pending grants.</p>
          ) : (
            pending.map((g) => (
              <article key={g.id}>
                <strong>{g.name}</strong> · {g.purpose}
                <p style={{ overflowWrap: 'anywhere' }}>{g.agent_id}</p>
                <p>Expires {new Date(g.expires_at).toISOString()}</p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void send('revoke-grant', { grantId: g.id })}
                >
                  Revoke grant
                </button>
              </article>
            ))
          )}
        </section>
      )}
      {grantId && !pending && (
        <button disabled={busy} onClick={() => void send('revoke-grant', { grantId })}>
          Revoke last grant
        </button>
      )}
    </details>
  );
}
