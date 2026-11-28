'use client';
import { tenantFetch } from '../../../lib/tenant-fetch';

import { useState } from 'react';
type Lead = {
  id: string;
  email: string | null;
  name: string | null;
  consented_at: string;
  status: string;
  notes: string;
};
export default function LeadsManager({
  tenantId,
  initialLeads
}: {
  tenantId: string;
  initialLeads: Lead[];
}) {
  const [leads, setLeads] = useState(initialLeads);
  const [q, setQ] = useState('');
  const [error, setError] = useState('');
  async function update(lead: Lead, status: string, notes: string) {
    const r = await tenantFetch(`/api/tenants/${tenantId}/leads/${lead.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status, notes })
    });
    if (!r.ok) {
      setError('Unable to save lead.');
      return;
    }
    const next = await r.json();
    setLeads(leads.map((x) => (x.id === lead.id ? { ...x, ...next } : x)));
  }
  const shown = leads.filter((x) =>
    `${x.email ?? ''} ${x.name ?? ''}`.toLowerCase().includes(q.toLowerCase())
  );
  return (
    <main className="page">
      <p className="eyebrow">CLIENT WORKSPACE</p>
      <h1>Leads</h1>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search leads" />
      {error && <p className="error">{error}</p>}
      <div className="table">
        {shown.map((l) => (
          <div key={l.id}>
            <span>
              <b>{l.name ?? l.email}</b>
              <small>
                {l.email ?? 'Name only'} · consented {new Date(l.consented_at).toLocaleString()}
              </small>
              <textarea
                defaultValue={l.notes}
                onBlur={(e) => update(l, l.status, e.target.value)}
              />
            </span>
            <select value={l.status} onChange={(e) => update(l, e.target.value, l.notes)}>
              <option value="new">New</option>
              <option value="contacted">Contacted</option>
              <option value="qualified">Qualified</option>
              <option value="closed">Closed</option>
            </select>
          </div>
        ))}
      </div>
    </main>
  );
}
