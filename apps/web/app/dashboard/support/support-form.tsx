'use client';
import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { tenantFetch } from '../../../lib/tenant-fetch';

export default function SupportForm({
  tenant,
  ticket,
  status,
  conversation,
  staff
}: {
  tenant: string;
  ticket?: string;
  status?: string;
  conversation?: string | undefined;
  staff?: boolean;
}) {
  const router = useRouter(),
    pending = useRef(false),
    retry = useRef({ payload: '', key: '' });
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  return (
    <form
      className="panel stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (pending.current) return;
        const form = e.currentTarget,
          fields = Object.fromEntries(new FormData(form));
        if (
          fields.status === 'closed' &&
          !window.confirm('Close this support ticket? Further replies will be disabled.')
        )
          return;
        const payload = JSON.stringify({ ...fields, expectedStatus: status });
        if (retry.current.payload !== payload)
          retry.current = { payload, key: crypto.randomUUID() };
        pending.current = true;
        setBusy(true);
        setNotice('');
        try {
          const r = await tenantFetch(
            '/api/tenants/' + tenant + '/support-tickets' + (ticket ? '/' + ticket : ''),
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ...JSON.parse(payload), requestId: retry.current.key })
            }
          );
          if (!r.ok) {
            setNotice(
              r.status === 409
                ? 'The case changed. Refresh and check the case before retrying.'
                : r.status === 429
                  ? 'Too many requests. Wait a minute before retrying.'
                  : 'Unable to save this request. Check your access and try again.'
            );
            return;
          }
          const result = await r.json();
          retry.current = { payload: '', key: '' };
          form.reset();
          setNotice('Saved.');
          router.push('/dashboard/support?tenant=' + tenant + '&ticket=' + (ticket ?? result.id));
          router.refresh();
        } catch {
          setNotice('Confirmation unavailable. Retry the same request to check its result.');
        } finally {
          pending.current = false;
          setBusy(false);
        }
      }}
    >
      <h2>{ticket ? 'Update case' : 'Open a support ticket'}</h2>
      {!ticket && (
        <>
          <label>
            Subject
            <input required maxLength={160} name="subject" />
          </label>
          {conversation && (
            <label>
              <input type="checkbox" name="conversationId" value={conversation} defaultChecked />{' '}
              Link the selected conversation to this case
            </label>
          )}
          <label>
            Category
            <select name="category">
              {['technical', 'billing', 'privacy', 'other'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
        </>
      )}
      <label>
        {ticket ? 'Reply' : 'Describe the issue'}
        <textarea name={ticket ? 'message' : 'description'} required maxLength={4000} />
      </label>
      {ticket && (
        <label>
          Case status
          <select name="status" defaultValue={status}>
            {[
              ...new Set(
                staff
                  ? [
                      'open',
                      'in_progress',
                      'waiting_for_customer',
                      'escalated',
                      'resolved',
                      'closed'
                    ]
                  : [status!, 'escalated', 'closed']
              )
            ].map((x) => (
              <option key={x} value={x}>
                {x.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
        </label>
      )}
      <button disabled={busy}>{busy ? 'Saving…' : ticket ? 'Save update' : 'Create ticket'}</button>
      <span role="status">{notice}</span>
    </form>
  );
}
