'use client';
import { AccessFrame } from '../access-frame';
import Link from 'next/link';
import { signupDestination } from '../../lib/referral-link';
import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
export default function Register() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const router = useRouter();
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(event.currentTarget)))
      });
      if (response.ok) {
        router.replace(signupDestination(window.location.hash));
        return;
      }
      setError(
        response.status === 409
          ? 'Unable to create this account. Try signing in or resetting your password.'
          : response.status === 429
            ? 'Too many attempts. Try again later.'
            : 'Check your email, workspace name and password.'
      );
    } catch {
      setError('Unable to reach the server. Try again.');
    }
    setBusy(false);
  }
  return (
    <AccessFrame flow="register">
      <form method="post" onSubmit={submit}>
        <h1>Create your workspace</h1>
        <label>
          Workspace name
          <input name="workspace" required maxLength={120} />
        </label>
        <label>
          Email
          <input name="email" type="email" autoComplete="email" required maxLength={320} />
        </label>
        <label>
          Password (at least 12 characters)
          <input
            name="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={12}
            maxLength={256}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <button disabled={!ready || busy}>{busy ? 'Creating workspace…' : 'Create account'}</button>
        <Link href="/login">Sign in</Link>
      </form>
    </AccessFrame>
  );
}
