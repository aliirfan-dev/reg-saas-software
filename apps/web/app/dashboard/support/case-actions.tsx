'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { tenantFetch } from '../../../lib/tenant-fetch';
export default function CaseActions({
  tenant,
  ticket,
  staff,
  operator,
  hasFeedback
}: {
  tenant: string;
  ticket: {
    id: string;
    status: string;
    priority: string;
    department: string;
    triage_revision: number;
    assigned_to: string | null;
  };
  operator: string | null;
  staff: boolean;
  hasFeedback: boolean;
}) {
  const router = useRouter(),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const [assign, setAssign] = useState(false);
  const show = staff
    ? ticket.status !== 'closed'
    : !hasFeedback && ['resolved', 'closed'].includes(ticket.status);
  return (
    <section className="panel">
      <h2>Case routing</h2>
      <p>
        {ticket.department} · {ticket.priority} priority ·{' '}
        {ticket.assigned_to ? 'Assigned to platform support' : 'Unassigned'}
      </p>
      {staff && ticket.assigned_to && (
        <p style={{ overflowWrap: 'anywhere' }}>
          Assigned operator · {operator ?? 'Unavailable. Reassign this case.'}
        </p>
      )}
      {show && (
        <form
          className="stack"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            setBusy(true);
            setNotice('');
            const f = Object.fromEntries(new FormData(e.currentTarget)),
              payload = staff
                ? { ...f, revision: ticket.triage_revision }
                : { ...f, rating: Number(f.rating) };
            try {
              const r = await tenantFetch(
                '/api/tenants/' +
                  tenant +
                  '/support-tickets/' +
                  ticket.id +
                  '/' +
                  (staff ? 'triage' : 'feedback'),
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(payload)
                }
              );
              if (r.status === 409 && (await r.json()).error === 'OPERATOR_UNAVAILABLE') {
                setNotice(
                  'No active platform operator matches that address. Check the email and try again.'
                );
                return;
              }
              setNotice(
                r.ok
                  ? 'Saved.'
                  : r.status === 409
                    ? 'This case has changed or feedback already exists. Reload to review.'
                    : 'Unable to save.'
              );
              if (r.ok) router.refresh();
            } catch {
              setNotice('Could not confirm the result. Reload to check.');
            } finally {
              setBusy(false);
            }
          }}
        >
          {staff ? (
            <>
              <label>
                Department
                <select name="department" defaultValue={ticket.department}>
                  {['support', 'engineering', 'billing', 'privacy'].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
              <label>
                Priority
                <select name="priority" defaultValue={ticket.priority}>
                  {['low', 'normal', 'high', 'urgent'].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
              <label>
                Assignment
                <select name="assignment" onChange={(e) => setAssign(e.target.value === 'assign')}>
                  <option value="keep">Keep assignment</option>
                  <option value="take">Assign to me</option>
                  <option value="assign">Assign by operator email</option>
                  <option value="release">Release assignment</option>
                </select>
              </label>
              {assign && (
                <label>
                  Platform operator email
                  <input type="email" maxLength={254} required autoComplete="off" name="operator" />
                </label>
              )}
            </>
          ) : (
            <>
              <label>
                Rate the resolution
                <select name="rating" required defaultValue="">
                  <option value="">Choose a rating</option>
                  {[1, 2, 3, 4, 5].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
              <label>
                Optional feedback
                <textarea name="comment" maxLength={1000} />
              </label>
            </>
          )}
          <button disabled={busy}>{staff ? 'Update routing' : 'Submit feedback'}</button>
        </form>
      )}
      <p role="status">{notice}</p>
    </section>
  );
}
