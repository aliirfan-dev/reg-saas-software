'use client';
import { AccessFrame } from '../access-frame';
import Link from 'next/link';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
export default function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  async function signIn(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      setError('');
      const r = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      if (r.ok) {
        const next = new URLSearchParams(window.location.search).get('next');
        const destination =
          next === '/api/mcp/oauth/authorize' || next?.startsWith('/api/mcp/oauth/authorize?')
            ? next
            : '/dashboard';
        router.replace(destination);
      } else
        setError(
          r.status === 429
            ? 'Too many sign-in attempts. Try again later.'
            : r.status >= 500
              ? 'Sign-in is temporarily unavailable. Try again.'
              : 'Unable to sign in with those credentials.'
        );
    } catch {
      setError('Unable to reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <AccessFrame flow="login">
      <form onSubmit={signIn}>
        <p className="eyebrow">RAG+</p>
        <h1>Sign in</h1>
        <label>
          Email
          <input
            autoComplete="username"
            required
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label>
          Password
          <input
            required
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        <Link href="/reset-password">Forgot password?</Link>
        <Link href="/register">Create a workspace</Link>
      </form>
    </AccessFrame>
  );
}
