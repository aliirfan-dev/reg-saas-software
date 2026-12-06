'use client';
import { AccessFrame } from '../access-frame';
import { tenantFetch } from '../../lib/tenant-fetch';

import { useActionToken } from '../../lib/use-action-token';
import Link from 'next/link';
import { Suspense, useState } from 'react';
export default function AcceptInvitation() {
  return (
    <Suspense fallback={<main className="auth">Loading invitation…</main>}>
      <InvitationForm />
    </Suspense>
  );
}

function InvitationForm() {
  const token = useActionToken();
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const response = await tenantFetch('/api/invitations/accept', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, password })
      });
      setMessage(
        response.ok
          ? 'Invitation accepted. You can now sign in.'
          : 'This invitation is invalid, expired, or has already been used.'
      );
    } catch {
      setMessage('Unable to reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <AccessFrame flow="invitation">
      <form onSubmit={submit}>
        <p className="eyebrow">WORKSPACE INVITATION</p>
        <h1>Join your team</h1>
        <p>
          New users should choose a password. Existing users must{' '}
          <a href="/login" target="_blank" rel="noreferrer">
            sign in with the invited account
          </a>
          , then return here and accept.
        </p>
        <label>
          New account password (at least 12 characters)
          <input
            minLength={12}
            autoComplete="new-password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Set your password"
          />
        </label>
        <button disabled={busy || !token}>{busy ? 'Accepting…' : 'Accept invitation'}</button>
        {!token && <p role="status">Open the link from your invitation email to continue.</p>}
        {message && <p role="status">{message}</p>}
        <Link href="/login">Back to sign in</Link>
      </form>
    </AccessFrame>
  );
}
