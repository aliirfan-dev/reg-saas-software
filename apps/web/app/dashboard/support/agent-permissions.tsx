'use client';
import { useState, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { tenantFetch } from '../../../lib/tenant-fetch';
type Agent = {
  id: string;
  name: string;
  scope: string;
  revoked_at: string | null;
  expired: boolean;
  expires_at: string | null;
  replaces_id: string | null;
};
const permissions = new Map([
  ['account:read', 'Account status, subscription and workspace counts'],
  ['usage:read', 'Current resource usage, limits, reservations and remaining capacity'],
  ['payments:read', 'Recorded payment amounts, currencies, dates and invoice IDs'],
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
  const [older, setOlder] = useState<Agent[]>([]);
  const [next, setNext] = useState(2);
  const [scope, setScope] = useState('account:read');
  async function loadMore() {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setNotice('');
    try {
      const res = await tenantFetch(
        '/api/tenants/' + tenant + '/support-access/agents?page=' + next,
        { method: 'GET' }
      );
      if (!res.ok) throw new Error();
      const rows: Agent[] = await res.json();
      setOlder((old) => [...old, ...rows]);
      setNext(rows.length === 100 ? next + 1 : 0);
      if (!rows.length) setNotice('End of credential history.');
    } catch {
      setNotice('Could not load more credentials. Try again.');
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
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
      setOlder([]);
      setNext(2);
      if (op === 'agents' || op === 'rotate-agent') {
        setSecret(data.credential);
        setNotice(
          'Credential created. Expires ' +
            new Date(data.expiresAt).toISOString() +
            '. Transfer directly to the integration secret store.'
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
        New credentials last one hour. Each customer read requires a single-use owner grant for one
        permission, valid for up to five minutes. Invoice, payment and ticket requests return up to
        20 records per grant. Never paste grants into a chat.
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
            <select name="scope" onChange={(e) => setScope(e.target.value)}>
              {Array.from(permissions.keys(), (scope) => (
                <option key={scope} value={scope}>
                  {scope}
                </option>
              ))}
              <option value="knowledge:read">Published product knowledge</option>
            </select>
            <small>{permissions.get(scope) ?? 'Published product knowledge only'}</small>
          </label>
          <button disabled={busy || !!secret}>Issue credential</button>
        </form>
      )}
      {!agents.length && <p>No agents registered for this workspace.</p>}
      {[...agents, ...older]
        .filter((item, index, rows) => rows.findIndex((a) => a.id === item.id) === index)
        .map((a) => (
          <article key={a.id}>
            <strong>{a.name}</strong> · {a.revoked_at ? 'Revoked' : a.scope}
            <p>
              Agent ID · <code style={{ overflowWrap: 'anywhere' }}>{a.id}</code>
            </p>
            {!a.revoked_at && (
              <p>{permissions.get(a.scope) ?? 'Published product knowledge only'}</p>
            )}
            {!a.revoked_at && (
              <p>
                {a.expires_at
                  ? (a.expired ? 'Expired ' : 'Expires ') + new Date(a.expires_at).toISOString()
                  : 'Legacy credential without expiry'}
              </p>
            )}
            {a.replaces_id && <p style={{ overflowWrap: 'anywhere' }}>Replaces {a.replaces_id}</p>}
            {!a.revoked_at && (
              <div className="actions">
                {owner && !a.expired && permissions.has(a.scope) && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (
                        window.confirm(
                          'Allow ' +
                            a.name +
                            ' (' +
                            a.id +
                            ') one read? ' +
                            permissions.get(a.scope)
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
                    disabled={busy || !!secret}
                    onClick={() => {
                      if (
                        window.confirm(
                          'Replace this credential now? All outstanding grants and the old key will stop working immediately.'
                        )
                      )
                        void send('rotate-agent', { agentId: a.id });
                    }}
                  >
                    Rotate credential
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
      {agents.length === 100 && next > 0 && (
        <button disabled={busy || !!secret} onClick={loadMore}>
          Load more agents
        </button>
      )}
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
