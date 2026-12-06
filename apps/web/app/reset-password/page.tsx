'use client';
import { AccessFrame } from '../access-frame';
import { useActionToken } from '../../lib/use-action-token';
import Link from 'next/link';
import { Suspense, useState } from 'react';
export default function ResetPassword() {
  return (
    <Suspense fallback={<main className="auth">Loading password reset…</main>}>
      <ResetPasswordForm />
    </Suspense>
  );
}

function ResetPasswordForm() {
  const token = useActionToken();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const path = token ? '/api/auth/password-reset/confirm' : '/api/auth/password-reset/request';
      const body = token ? { token, password } : { email };
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      setMessage(
        response.ok
          ? token
            ? 'Password reset. You can now sign in.'
            : 'Request received. Check your inbox and spam folder. If no message arrives, retry or contact support.'
          : 'This reset request is invalid or expired.'
      );
    } catch {
      setMessage('Unable to reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <AccessFrame flow="reset">
      <form onSubmit={submit}>
        <p className="eyebrow">ACCOUNT SECURITY</p>
        <h1>{token ? 'Set a new password' : 'Reset password'}</h1>
        {token ? (
          <label>
            New password (at least 12 characters)
            <input
              required
              minLength={12}
              autoComplete="new-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="New password"
            />
          </label>
        ) : (
          <label>
            Email address
            <input
              required
              autoComplete="email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="Email address"
            />
          </label>
        )}
        <button disabled={busy}>
          {busy ? 'Submitting…' : token ? 'Save password' : 'Send reset instructions'}
        </button>
        {message && <p role="status">{message}</p>}
        <Link href="/login">Back to sign in</Link>
      </form>
    </AccessFrame>
  );
}
