'use client';
import { PageIntro } from '../page-intro';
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
  const [saving, setSaving] = useState(''),
    [notice, setNotice] = useState('');
  async function update(lead: Lead, status: string, notes: string) {
    if (saving) return;
    setSaving(lead.id);
    setError('');
    setNotice('');
    try {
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
      setLeads((rows) => rows.map((x) => (x.id === lead.id ? { ...x, ...next } : x)));
      setNotice('Lead saved.');
    } catch {
      setError('Could not save this lead. Try again.');
    } finally {
      setSaving('');
    }
  }
  const shown = leads.filter((x) =>
    `${x.email ?? ''} ${x.name ?? ''}`.toLowerCase().includes(q.toLowerCase())
  );
  return (
    <main className="page">
      <PageIntro
        title="Leads"
        description="Review contacts who gave consent and keep track of follow-up."
        section="Inbox"
        icon="leads"
      />
      <label>
        Search leads
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search leads" />
      </label>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {!shown.length && <p className="panel">No leads match this search.</p>}
      <div className="table">
        {shown.map((l) => (
          <div key={l.id}>
            <span>
              <b>{l.name ?? l.email}</b>
              <small>
                {l.email ?? 'Name only'} · consented {new Date(l.consented_at).toLocaleString()}
              </small>
            </span>
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                void update(l, String(data.get('status')), String(data.get('notes')));
              }}
            >
              <label>
                Internal notes
                <textarea name="notes" maxLength={4000} defaultValue={l.notes} />
              </label>
              <label>
                Lead status
                <select name="status" defaultValue={l.status}>
                  <option value="new">New</option>
                  <option value="contacted">Contacted</option>
                  <option value="qualified">Qualified</option>
                  <option value="closed">Closed</option>
                </select>
              </label>
              <button disabled={Boolean(saving)}>
                {saving === l.id ? 'Saving…' : 'Save lead'}
              </button>
            </form>
          </div>
        ))}
      </div>
    </main>
  );
}
