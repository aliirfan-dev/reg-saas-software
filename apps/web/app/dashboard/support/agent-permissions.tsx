'use client';
import { useState, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { tenantFetch } from '../../../lib/tenant-fetch';
type Agent = { id: string; name: string; scope: string; revoked_at: string | null };
export default function AgentPermissions({
  tenant,
  staff,
  owner,
  agents
}: {
  tenant: string;
  staff: boolean;
  owner: boolean;
  agents: Agent[];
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
        setNotice('Request declined. Check your permissions and retry.');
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
          'One account read authorized. Expires ' +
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
        Each account read needs an active agent credential and a five-minute, single-use grant from
        a workspace owner. Only account status, plan and workspace counts are shared.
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
              <option value="account:read">Verified account summary</option>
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
          {!a.revoked_at && (
            <div className="actions">
              {owner && a.scope === 'account:read' && (
                <button
                  disabled={busy}
                  onClick={() => {
                    if (
                      window.confirm(
                        'Allow ' + a.name + ' to read this workspace’s account summary once?'
                      )
                    )
                      void send('grant', { agentId: a.id, consent: true, purpose: 'account:read' });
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
      {grantId && (
        <button disabled={busy} onClick={() => void send('revoke-grant', { grantId })}>
          Revoke last grant
        </button>
      )}
    </details>
  );
}
