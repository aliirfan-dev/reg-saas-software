'use client';
import { useEffect, useState, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { tenantFetch } from '../../../lib/tenant-fetch';
export default function EmailVerification({
  tenant,
  verifiedAt
}: {
  tenant: string;
  verifiedAt: string | null;
}) {
  const [link, setLink] = useState(''),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const pending = useRef(false),
    router = useRouter();
  useEffect(() => {
    const hash = new URLSearchParams(location.hash.slice(1));
    if (hash.has('verifyEmail')) {
      if (hash.get('workspace') === tenant) setLink(hash.get('verifyEmail') ?? '');
      history.replaceState(history.state, '', location.pathname + location.search);
    }
  }, [tenant]);
  async function submit(op: string, data: Record<string, string>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setNotice('');
    try {
      const r = await tenantFetch('/api/tenants/' + tenant + '/email-verification/' + op, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data)
      });
      if (!r.ok) {
        setNotice(
          r.status === 429
            ? 'Too many attempts. Wait a minute before trying again.'
            : r.status === 503
              ? 'Email delivery unavailable. Try again later.'
              : 'Verification unavailable or expired. Request a new code.'
        );
        return;
      }
      const result = await r.json();
      if (result.status === 'sent') {
        setLink('');
        setNotice('Check your registered email for a code or verification link.');
      } else {
        setNotice('Email verified.');
        router.refresh();
      }
    } catch {
      setNotice('Unable to confirm the result. Reload and try again.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  if (verifiedAt)
    return <p>Registered email verified · {new Date(verifiedAt).toISOString().slice(0, 10)}</p>;
  return (
    <details className="stack" open={link ? true : undefined}>
      <summary>Verify your registered email</summary>
      <button type="button" disabled={busy} onClick={() => void submit('request', {})}>
        Send verification email
      </button>
      {link ? (
        <button disabled={busy} onClick={() => void submit('confirm', { link })}>
          Confirm email link
        </button>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void submit('confirm', { code: String(new FormData(e.currentTarget).get('code')) });
          }}
        >
          <label>
            Six-digit code
            <input
              required
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
            />
          </label>
          <button disabled={busy}>Verify code</button>
        </form>
      )}
      <p role="status">{notice}</p>
    </details>
  );
}
