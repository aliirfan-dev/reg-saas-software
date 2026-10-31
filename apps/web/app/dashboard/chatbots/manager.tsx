'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
type Bot = {
  id: string;
  name: string;
  welcome_message: string;
  language: string;
  instructions: string;
  response_style: string;
  is_active: boolean;
};
export default function BotManager({
  tenantId,
  initialBots
}: {
  tenantId: string;
  initialBots: Bot[];
}) {
  const [bots, setBots] = useState(initialBots);
  const [name, setName] = useState('');
  const [welcome, setWelcome] = useState('How can I help you today?');
  const [error, setError] = useState('');
  const router = useRouter();
  async function call(path: string, method: string, body?: unknown) {
    const init: RequestInit = {
      method,
      headers: { 'content-type': 'application/json' }
    };
    if (body) init.body = JSON.stringify(body);
    const r = await fetch(`/api/tenants/${tenantId}/chatbots${path}`, init);
    if (!r.ok) throw new Error();
    return r.status === 204 ? null : r.json();
  }
  async function create(e: React.FormEvent) {
    e.preventDefault();
    try {
      const b = await call('', 'POST', { name, welcomeMessage: welcome });
      setBots([...bots, b]);
      setName('');
    } catch {
      setError('Unable to save chatbot.');
    }
  }
  async function toggle(b: Bot) {
    try {
      const u = await call(`/${b.id}`, 'PATCH', { isActive: !b.is_active });
      setBots(bots.map((x) => (x.id === b.id ? { ...x, ...u } : x)));
      router.refresh();
    } catch {
      setError('Unable to update chatbot.');
    }
  }
  async function remove(b: Bot) {
    if (!confirm(`Delete ${b.name}?`)) return;
    try {
      await call(`/${b.id}`, 'DELETE');
      setBots(bots.filter((x) => x.id !== b.id));
    } catch {
      setError('Unable to delete chatbot.');
    }
  }
  return (
    <>
      <form className="botform" onSubmit={create}>
        <input
          required
          maxLength={120}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Chatbot name"
        />
        <input
          required
          maxLength={500}
          value={welcome}
          onChange={(e) => setWelcome(e.target.value)}
          placeholder="Welcome message"
        />
        <button>Create chatbot</button>
      </form>
      {error && <p className="error">{error}</p>}
      {bots.length === 0 ? (
        <section className="panel">
          <h2>No chatbots yet</h2>
          <p>
            Create a chatbot to define its greeting and instructions. Provider configuration is
            required before testing real responses.
          </p>
        </section>
      ) : (
        <div className="table">
          {bots.map((b) => (
            <div key={b.id}>
              <span>
                <b>{b.name}</b>
                <small>
                  {b.language} · {b.response_style} · {b.is_active ? 'Active' : 'Disabled'}
                </small>
              </span>
              <section>
                <button onClick={() => toggle(b)}>{b.is_active ? 'Disable' : 'Enable'}</button>
                <button className="danger" onClick={() => remove(b)}>
                  Delete
                </button>
              </section>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
