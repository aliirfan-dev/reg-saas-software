'use client';
import Link from 'next/link';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
export default function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const router = useRouter();
  async function signIn(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    const r = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    if (r.ok) router.push('/dashboard');
    else setError('Unable to sign in with those credentials.');
  }
  return (
    <main className="auth">
      <form onSubmit={signIn}>
        <p className="eyebrow">RAG BUSINESS PLATFORM</p>
        <h1>
          Knowledge,
          <br />
          <i>made decisive.</i>
        </h1>
        <label>
          Email
          <input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password
          <input
            required
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && <p className="error">{error}</p>}
        <button>Sign in</button>
        <Link href="/register">Create a workspace</Link>
      </form>
    </main>
  );
}
