'use client';

import { useMemo, useState } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';
const PAGE_SIZE = 100;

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
  origin?: 'manual' | 'automatic';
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
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(initialMemories.length);
  const [hasMore, setHasMore] = useState(initialMemories.length === PAGE_SIZE);
  const [loadingList, setLoadingList] = useState(false);
  const botNames = useMemo(() => new Map(bots.map((bot) => [bot.id, bot.name])), [bots]);
  const visibleMemories = memories;

  async function searchMemories(event: React.FormEvent) {
    event.preventDefault();
    setLoadingList(true);
    setError('');
    try {
      const params = new URLSearchParams({ q: search, limit: String(PAGE_SIZE), offset: '0' });
      const response = await tenantFetch(`/api/tenants/${tenantId}/memories?${params}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? 'Unable to search memories.');
      setMemories(payload as Memory[]);
      setOffset((payload as Memory[]).length);
      setHasMore((payload as Memory[]).length === PAGE_SIZE);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to search memories.');
    } finally {
      setLoadingList(false);
    }
  }

  async function loadMore() {
    setLoadingList(true);
    setError('');
    try {
      const params = new URLSearchParams({
        q: search,
        limit: String(PAGE_SIZE),
        offset: String(offset)
      });
      const response = await tenantFetch(`/api/tenants/${tenantId}/memories?${params}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? 'Unable to load more memories.');
      setMemories((current) => [...current, ...(payload as Memory[])]);
      setOffset((current) => current + (payload as Memory[]).length);
      setHasMore((payload as Memory[]).length === PAGE_SIZE);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to load more memories.');
    } finally {
      setLoadingList(false);
    }
  }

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
        <form className="botform memory-form" onSubmit={save}>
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
          <label className="memory-content">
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
        <form className="botform" onSubmit={searchMemories}>
          <label>
            Search memories
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search title or content"
              maxLength={160}
            />
          </label>
          <button disabled={loadingList}>{loadingList ? 'Searching…' : 'Search'}</button>
        </form>
        {visibleMemories.length === 0 ? (
          <p>
            {memories.length === 0
              ? 'No memories are stored. Add approved context above when it will help future answers.'
              : 'No memories match this search.'}
          </p>
        ) : (
          <div className="table">
            {visibleMemories.map((memory) => (
              <article key={memory.id} className="memory-row">
                <div>
                  <h3>{memory.title}</h3>
                  <p>{memory.content}</p>
                  <small>
                    {memory.scope === 'workspace' ? 'Workspace' : 'Personal'}
                    {` · ${memory.origin === 'automatic' ? 'Extracted with consent' : 'Added manually'}`}
                    {memory.chatbot_id
                      ? ` · ${botNames.get(memory.chatbot_id) ?? 'Associated chatbot'}`
                      : ''}
                    {' · Expires '}
                    {new Date(memory.expires_at).toLocaleString()}
                    {' · Confirmed '}
                    {new Date(memory.consented_at).toLocaleDateString()}
                    {new Date(memory.expires_at).getTime() <= Date.now()
                      ? ' · Expired; excluded from retrieval'
                      : ''}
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
        {hasMore && (
          <button type="button" disabled={loadingList} onClick={() => void loadMore()}>
            {loadingList ? 'Loading…' : 'Load more memories'}
          </button>
        )}
      </section>
    </>
  );
}
