'use client';
import { tenantFetch } from '../../lib/tenant-fetch';

import { useActionToken } from '../../lib/use-action-token';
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
  async function submit(event: React.FormEvent) {
    event.preventDefault();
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
  }
  return (
    <main className="auth">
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
        <input
          minLength={12}
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Set your password"
        />
        <button>Accept invitation</button>
        {message && <p>{message}</p>}
      </form>
    </main>
  );
}
