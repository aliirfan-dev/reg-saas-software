'use client';
import { useActionToken } from '../../lib/use-action-token';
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
  async function submit(event: React.FormEvent) {
    event.preventDefault();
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
  }
  return (
    <main className="auth">
      <form onSubmit={submit}>
        <p className="eyebrow">ACCOUNT SECURITY</p>
        <h1>{token ? 'Set a new password' : 'Reset password'}</h1>
        {token ? (
          <input
            required
            minLength={12}
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="New password"
          />
        ) : (
          <input
            required
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="Email address"
          />
        )}
        <button>{token ? 'Save password' : 'Send reset instructions'}</button>
        {message && <p>{message}</p>}
      </form>
    </main>
  );
}
