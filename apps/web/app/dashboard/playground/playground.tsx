'use client';
import { tenantFetch } from '../../../lib/tenant-fetch';

import { useState } from 'react';
type Bot = { id: string; name: string; is_active: boolean };
type Result = {
  status: 'answered' | 'no_context';
  answer: string | null;
  sources: { documentId: string; chunkId: string; filename: string; distance: number }[];
};
export default function Playground({ tenantId, bots }: { tenantId: string; bots: Bot[] }) {
  const [bot, setBot] = useState(bots.find((b) => b.is_active)?.id ?? ''),
    [question, setQuestion] = useState(''),
    [result, setResult] = useState<Result | null>(null),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  async function ask(e: React.FormEvent) {
    e.preventDefault();
    if (!bot || !question.trim()) return;
    setBusy(true);
    setMessage('');
    setResult(null);
    try {
      const r = await tenantFetch(`/api/tenants/${tenantId}/chatbots/${bot}/playground`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question })
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error ?? 'Playground request failed');
      setResult(data);
      if (data.status === 'no_context') setMessage('No indexed knowledge matched this question.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Unable to request an answer.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <form className="stack" onSubmit={ask}>
        <label>
          Chatbot
          <select value={bot} onChange={(e) => setBot(e.target.value)} required>
            <option value="">Select an active chatbot</option>
            {bots
              .filter((b) => b.is_active)
              .map((b) => (
                <option value={b.id} key={b.id}>
                  {b.name}
                </option>
              ))}
          </select>
        </label>
        <label>
          Question
          <textarea
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            required
            placeholder="Ask a question grounded in your indexed documents"
          />
        </label>
        <button disabled={busy || !bot}>
          {busy ? 'Retrieving and generating…' : 'Ask chatbot'}
        </button>
      </form>
      {message && <p className="notice">{message}</p>}
      {result?.status === 'answered' && (
        <section className="panel">
          <h2>Answer</h2>
          <p>{result.answer}</p>
          <h3>Retrieved sources</h3>
          <div className="table">
            {result.sources.map((source) => (
              <div key={source.chunkId}>
                <span>
                  <b>{source.filename}</b>
                  <small>
                    Chunk {source.chunkId} · similarity distance {source.distance.toFixed(4)}
                  </small>
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
