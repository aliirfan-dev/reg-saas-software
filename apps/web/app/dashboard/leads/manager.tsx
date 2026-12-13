'use client';
import { PageIntro } from '../page-intro';
import { tenantFetch } from '../../../lib/tenant-fetch';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
const signals = {
  need: 'Need confirmed',
  budget: 'Budget confirmed',
  authority: 'Decision maker identified',
  timing: 'Timeline confirmed'
};
type Signal = keyof typeof signals;
const keys = Object.keys(signals) as Signal[];
type Lead = {
  criteria: Signal[];
  score: number | null;
  id: string;
  email: string | null;
  name: string | null;
  consented_at: string;
  status: string;
  notes: string;
  revision: number;
  follow_up: string | null;
  conversation_id: string | null;
  demos: number;
  converted_at: string | null;
  history: { at: string; status: string; followUp: string | null }[];
};
export default function LeadsManager({
  tenantId,
  owner,
  policy,
  initialLeads,
  hasNext,
  query
}: {
  tenantId: string;
  owner: boolean;
  policy: (Record<Signal, number> & { revision: number }) | null;
  initialLeads: Lead[];
  hasNext: boolean;
  query: string;
}) {
  const router = useRouter(),
    filters = new URLSearchParams(query),
    page = Number(filters.get('page'));
  function href(n: number) {
    const params = new URLSearchParams(query);
    params.set('page', String(n));
    return '/dashboard/leads?' + params;
  }
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(''),
    [notice, setNotice] = useState('');
  async function update(
    lead: Lead,
    status: string,
    notes: string,
    followUp: string,
    criteria: FormDataEntryValue[]
  ) {
    if (saving) return;
    setSaving(lead.id);
    setError('');
    setNotice('');
    try {
      const r = await tenantFetch(`/api/tenants/${tenantId}/leads/${lead.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          criteria,
          status,
          notes,
          followUp: followUp || null,
          revision: lead.revision
        })
      });
      if (!r.ok) {
        setError(
          r.status === 409
            ? 'Another operator edited this lead. Copy your notes and reload before retrying.'
            : 'Unable to save lead. Check the date and notes.'
        );
        return;
      }
      router.refresh();
      setNotice('Lead saved.');
    } catch {
      setError('Could not save this lead. Try again.');
    } finally {
      setSaving('');
    }
  }
  return (
    <main className="page">
      <PageIntro
        title="Leads"
        description="Review contacts who gave consent and keep track of follow-up."
        section="Inbox"
        icon="leads"
      />

      {owner && (
        <details className="panel" id="scoring">
          <summary>
            Scoring policy · {policy ? 'version ' + policy.revision : 'not configured'}
          </summary>
          <p>
            Assign 100 points across four signals. Saving recalculates every lead without changing
            its stage.
          </p>
          <form
            className="stack"
            key={policy?.revision ?? 0}
            onSubmit={async (e) => {
              e.preventDefault();
              if (saving) return;
              const form = new FormData(e.currentTarget);
              setNotice('');
              setError('');
              if (keys.reduce((sum, k) => sum + Number(form.get(k)), 0) !== 100) {
                setError('Points must add up to 100.');
                return;
              }
              setSaving('scoring');
              try {
                const r = await tenantFetch('/api/tenants/' + tenantId + '/leads/scoring', {
                  method: 'PATCH',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    ...Object.fromEntries(keys.map((k) => [k, Number(form.get(k))])),
                    revision: policy?.revision ?? 0
                  })
                });
                if (!r.ok) {
                  setError(
                    r.status === 409
                      ? 'Scoring changed. Reload before editing.'
                      : 'Could not save scoring.'
                  );
                  return;
                }
                setNotice('Scoring saved.');
                router.refresh();
              } catch {
                setError('Reload to confirm the scoring policy.');
              } finally {
                setSaving('');
              }
            }}
          >
            {keys.map((k) => (
              <label key={k}>
                {signals[k]}
                <input
                  name={k}
                  type="number"
                  required
                  min={0}
                  max={100}
                  step={1}
                  defaultValue={policy?.[k]}
                />
              </label>
            ))}
            <button disabled={!!saving}>Save scoring</button>
          </form>
        </details>
      )}
      <form className="panel stack">
        <label>
          Search leads
          <input
            name="q"
            maxLength={160}
            defaultValue={filters.get('q') ?? ''}
            placeholder="Name or email"
          />
        </label>
        <label>
          Status
          <select name="status" defaultValue={filters.get('status') ?? ''}>
            <option value="">Any status</option>
            {['new', 'contacted', 'qualified', 'closed'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          Segment
          <select name="follow" defaultValue={filters.get('follow') ?? ''}>
            <option value="">All leads</option>
            <option value="due">Due today or overdue (UTC)</option>
            <option value="scheduled">Scheduled follow-up</option>
            <option value="converted">Demo converted</option>
          </select>
        </label>
        <div className="actions">
          <button>Filter leads</button>
          <Link href="/dashboard/leads">Clear filters</Link>
        </div>
      </form>
      <nav className="actions" aria-label="Lead pages">
        {page > 1 && <Link href={href(page - 1)}>Previous leads</Link>}
        <span>Page {page}</span>
        {hasNext && <Link href={href(page + 1)}>Next leads</Link>}
      </nav>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {!initialLeads.length && <p className="panel">No leads match this search.</p>}
      <div className="table">
        {initialLeads.map((l) => (
          <div key={l.id + ':' + l.revision}>
            <span>
              <b style={{ overflowWrap: 'anywhere' }}>{l.name ?? l.email}</b>
              <small style={{ overflowWrap: 'anywhere' }}>
                {l.email ?? 'Name only'} · consented {new Date(l.consented_at).toLocaleString()}
              </small>
              <small>
                Demos · {l.demos}
                {l.converted_at ? ' · Converted ' + l.converted_at.slice(0, 10) : ''}
              </small>
              <small>
                {l.score === null ? 'Scoring not configured' : 'Lead score · ' + l.score + '/100'}
              </small>
              {l.conversation_id && (
                <Link href={'/dashboard/conversations?conversation=' + l.conversation_id}>
                  Open conversation
                </Link>
              )}
              {l.history.length > 0 && (
                <details>
                  <summary>Recent changes</summary>
                  <ol>
                    {l.history.map((h, i) => (
                      <li key={i}>
                        {h.at.slice(0, 16).replace('T', ' ')} · {h.status}
                        {h.followUp ? ' · Follow-up ' + h.followUp : ''}
                      </li>
                    ))}
                  </ol>
                </details>
              )}
            </span>
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                void update(
                  l,
                  String(data.get('status')),
                  String(data.get('notes')),
                  String(data.get('followUp')),
                  data.getAll('criteria')
                );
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
              <label>
                Follow-up date (UTC)
                <input type="date" name="followUp" defaultValue={l.follow_up ?? ''} />
                <small>Closing a lead clears its follow-up date.</small>
              </label>
              <details>
                <summary>Qualification evidence</summary>
                <p>Check only confirmed signals. Unchecked signals add no points.</p>
                {keys.map((k) => (
                  <label key={k}>
                    <input
                      type="checkbox"
                      name="criteria"
                      value={k}
                      defaultChecked={l.criteria.includes(k)}
                    />{' '}
                    {signals[k]}
                    {policy ? ' · ' + policy[k] + ' pts' : ''}
                  </label>
                ))}
              </details>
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
