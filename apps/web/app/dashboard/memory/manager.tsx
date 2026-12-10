'use client';

import { useMemo, useState } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';

export type Memory = {
  id: string;
  scope: 'workspace' | 'user';
  owner_user_id: string | null;
  chatbot_id: string | null;
  title: string;
  content: string;
  expires_at: string;
  consented_at: string;
  created_at: string;
};
export type MemoryBot = { id: string; name: string };

export default function MemoryManager({
  tenantId,
  canManageWorkspace,
  memories: initialMemories,
  bots
}: {
  tenantId: string;
  canManageWorkspace: boolean;
  memories: Memory[];
  bots: MemoryBot[];
}) {
  const [memories, setMemories] = useState(initialMemories);
  const [scope, setScope] = useState<'workspace' | 'user'>(
    canManageWorkspace ? 'workspace' : 'user'
  );
  const [chatbotId, setChatbotId] = useState('');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [expiresAt, setExpiresAt] = useState(() => {
    const date = new Date(Date.now() + 90 * 86400000);
    date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
    return date.toISOString().slice(0, 16);
  });
  const [consent, setConsent] = useState(false);
  const [editing, setEditing] = useState<Memory | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const botNames = useMemo(() => new Map(bots.map((bot) => [bot.id, bot.name])), [bots]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await tenantFetch(
        `/api/tenants/${tenantId}/memories${editing ? `/${editing.id}` : ''}`,
        {
          method: editing ? 'PATCH' : 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            scope,
            chatbotId: chatbotId || null,
            title,
            content,
            expiresAt: new Date(expiresAt).toISOString(),
            consent
          })
        }
      );
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? 'Unable to save memory.');
      setMemories((current) =>
        editing
          ? current.map((memory) => (memory.id === payload.id ? payload : memory))
          : [payload, ...current]
      );
      setTitle('');
      setContent('');
      setConsent(false);
      setEditing(null);
      setNotice(
        `Memory ${editing ? 'updated' : 'saved'} and available only to chatbots with the matching memory scope enabled.`
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to save memory.');
    } finally {
      setBusy(false);
    }
  }

  function edit(memory: Memory) {
    setEditing(memory);
    setScope(memory.scope);
    setChatbotId(memory.chatbot_id ?? '');
    setTitle(memory.title);
    setContent(memory.content);
    const date = new Date(memory.expires_at);
    date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
    setExpiresAt(date.toISOString().slice(0, 16));
    setConsent(false);
    setError('');
    setNotice('Review the memory and confirm authorization again before saving changes.');
  }

  function cancelEdit() {
    setEditing(null);
    setTitle('');
    setContent('');
    setConsent(false);
  }

  async function remove(memory: Memory) {
    if (!confirm(`Delete “${memory.title}” permanently?`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await tenantFetch(`/api/tenants/${tenantId}/memories/${memory.id}`, {
        method: 'DELETE'
      });
      if (!response.ok) throw new Error('Unable to delete this memory.');
      setMemories((current) => current.filter((item) => item.id !== memory.id));
      setNotice('Memory deleted.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to delete this memory.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <section className="panel">
        <h2>{editing ? 'Update approved memory' : 'Add an approved memory'}</h2>
        <p>
          Save only information you are authorized to share with the configured AI provider. Each
          save requires your confirmation and an expiry date no more than one year away.
        </p>
        <form className="botform" onSubmit={save}>
          <label>
            Memory scope
            <select
              value={scope}
              onChange={(event) => setScope(event.target.value as typeof scope)}
            >
              {canManageWorkspace && <option value="workspace">Workspace shared context</option>}
              <option value="user">My personal context</option>
            </select>
          </label>
          <label>
            Chatbot association
            <select value={chatbotId} onChange={(event) => setChatbotId(event.target.value)}>
              <option value="">Available to enabled chatbots</option>
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Title
            <input
              required
              minLength={1}
              maxLength={160}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label>
            Memory
            <textarea
              required
              minLength={1}
              maxLength={4000}
              rows={5}
              value={content}
              onChange={(event) => setContent(event.target.value)}
            />
          </label>
          <label>
            Expires
            <input
              required
              type="datetime-local"
              value={expiresAt}
              onChange={(event) => setExpiresAt(event.target.value)}
            />
          </label>
          <label className="memory-consent">
            <input
              type="checkbox"
              checked={consent}
              onChange={(event) => setConsent(event.target.checked)}
              required
            />
            I confirm I am authorized to store this information and allow enabled chatbots to use it
            as context.
          </label>
          <button disabled={busy || !consent}>
            {busy ? 'Saving…' : editing ? 'Save changes' : 'Save memory'}
          </button>
          {editing && (
            <button type="button" className="secondary" disabled={busy} onClick={cancelEdit}>
              Cancel edit
            </button>
          )}
        </form>
      </section>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="success" role="status">
          {notice}
        </p>
      )}
      <section className="panel">
        <h2>Review memories</h2>
        {memories.length === 0 ? (
          <p>
            No memories are stored. Add approved context above when it will help future answers.
          </p>
        ) : (
          <div className="table">
            {memories.map((memory) => (
              <article key={memory.id} className="memory-row">
                <div>
                  <h3>{memory.title}</h3>
                  <p>{memory.content}</p>
                  <small>
                    {memory.scope === 'workspace' ? 'Workspace' : 'Personal'}
                    {memory.chatbot_id
                      ? ` · ${botNames.get(memory.chatbot_id) ?? 'Associated chatbot'}`
                      : ''}
                    {' · Expires '}
                    {new Date(memory.expires_at).toLocaleString()}
                    {' · Confirmed '}
                    {new Date(memory.consented_at).toLocaleDateString()}
                  </small>
                </div>
                <div className="actions">
                  <button type="button" disabled={busy} onClick={() => edit(memory)}>
                    Edit
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={busy}
                    onClick={() => void remove(memory)}
                  >
                    Delete
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </>
  );
}
