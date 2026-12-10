'use client';
import { useState } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';
type Connection = {
  id: string;
  client_id: string;
  scopes: string[];
  created_at: string;
  expires_at: string;
  access_until: string | null;
  revoked_at: string | null;
  last_seen: string | null;
  last_tool: string | null;
};
type Data = { resource: string; permissions: string[]; connections: Connection[] };
export default function Manager({ path, initial }: { path: string; initial: Data }) {
  const [data, setData] = useState(initial),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function refresh() {
    const r = await tenantFetch(path, { cache: 'no-store' });
    if (!r.ok) throw new Error('Unable to refresh client connections.');
    setData(await r.json());
  }
  async function revoke(id: string) {
    if (!confirm('Disconnect this client and revoke its active access and refresh tokens?')) return;
    setBusy(true);
    setError('');
    try {
      const r = await tenantFetch(path + '/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id })
      });
      if (!r.ok) throw new Error('The connection could not be revoked. Refresh and try again.');
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack">
      <section className="panel">
        <h2>Connect ChatGPT</h2>
        <p>
          Add this endpoint as a remote MCP connector and use OAuth with automatic client
          registration (DCR). Sign in with a workspace owner account and review the scopes before
          approving. ChatGPT supports DCR and will provide its connector callback during setup.
        </p>
        <code>{data.resource}</code>
        <p>
          OAuth authorization code with PKCE is advertised. ChatGPT callback registration depends on
          its connector mode and exact callback URL.
        </p>
      </section>
      <section className="panel">
        <h2>Connect Claude</h2>
        <p>
          Add a remote custom connector using this endpoint and select OAuth with Automatic
          registration (DCR). Sign in as the workspace owner and review the requested permissions.
        </p>
        <code>{data.resource}</code>
        <p>
          Claude documents the callback https://claude.ai/api/mcp/auth_callback for manually
          registered clients.
        </p>
      </section>
      <section className="panel">
        <h2>Generic MCP clients</h2>
        <p>
          Use Streamable HTTP over HTTPS. Granted scopes are shown below after authorization. Keep
          tokens private and disconnect a client here to revoke access.
        </p>
        <button
          disabled={busy}
          onClick={() => {
            setBusy(true);
            refresh()
              .catch((e) => setError(e.message))
              .finally(() => setBusy(false));
          }}
        >
          Refresh
        </button>
        {error && <p role="alert">{error}</p>}
      </section>
      <section className="panel">
        <h2>Connected clients</h2>
        {!data.connections.length && <p>No clients have been authorized.</p>}
        {data.connections.map((c) => (
          <article key={c.id}>
            <h3>{c.client_id}</h3>
            <p>
              {c.revoked_at ? 'Revoked' : c.access_until ? 'Connected' : 'Authorization pending'} ·
              Authorized {new Date(c.created_at).toLocaleString()}
            </p>
            <p>Permissions: {c.scopes.join(', ')}</p>
            <p>
              Last request: {c.last_seen ? new Date(c.last_seen).toLocaleString() : 'Never'} · Last
              tool: {c.last_tool ? new Date(c.last_tool).toLocaleString() : 'Never'}
            </p>
            {!c.revoked_at && (
              <button disabled={busy} onClick={() => revoke(c.id)}>
                Disconnect
              </button>
            )}
          </article>
        ))}
      </section>
      <section className="panel">
        <h2>Available scopes</h2>
        <ul>
          {data.permissions.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      </section>
    </div>
  );
}
