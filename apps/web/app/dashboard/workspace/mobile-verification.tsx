'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { tenantFetch } from '../../../lib/tenant-fetch';
export type MobileStatus = { available: boolean; revision: number; verifiedAt: string | null };
export function MobileVerification({ tenant, mobile }: { tenant: string; mobile: MobileStatus }) {
  const [busy, setBusy] = useState(false),
    [note, setNote] = useState(''),
    [sent, setSent] = useState(false);
  const router = useRouter();
  async function run(op: string, body: object) {
    if (busy) return;
    setBusy(true);
    setNote('');
    try {
      const r = await tenantFetch('/api/tenants/' + tenant + '/phone-verification/' + op, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (!r.ok) {
        setNote(
          r.status === 429
            ? 'Too many attempts. Wait before retrying.'
            : r.status === 409
              ? 'The contact changed. Reload the workspace.'
              : r.status === 503
                ? 'SMS delivery unavailable. Try later.'
                : 'Verification failed. Request a new code in this session.'
        );
        return;
      }
      if (op === 'confirm') {
        setNote('Phone verified.');
        router.refresh();
      } else {
        setSent(true);
        setNote('Code sent. Enter it in this session within five minutes.');
      }
    } catch {
      setNote('Unable to confirm verification status. Reload before retrying.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel">
      <h2>Business phone verification</h2>
      {mobile.verifiedAt ? (
        <p>Phone verified on {new Date(mobile.verifiedAt).toISOString().slice(0, 10)}</p>
      ) : !mobile.available ? (
        <p>Phone verification is unavailable. SMS delivery is not configured.</p>
      ) : (
        <>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void run('request', { consent: true, revision: mobile.revision });
            }}
          >
            <label>
              <input type="checkbox" required name="smsConsent" /> I have permission to send a
              verification SMS to the saved business phone.
            </label>
            <button disabled={busy}>{sent ? 'Request another code' : 'Send SMS code'}</button>
          </form>
          {sent && (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                const form = e.currentTarget;
                const code = new FormData(form).get('smsCode');
                form.reset();
                void run('confirm', { code });
              }}
            >
              <label>
                Six-digit SMS code
                <input
                  name="smsCode"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                />
              </label>
              <button disabled={busy}>Verify phone</button>
            </form>
          )}
          <p role="status">{note}</p>
        </>
      )}
    </section>
  );
}
