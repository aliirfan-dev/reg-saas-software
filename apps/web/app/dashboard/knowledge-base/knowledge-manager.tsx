'use client';
import WebsiteImport from './website-import';
import { tenantFetch } from '../../../lib/tenant-fetch';

import { useMemo, useRef, useState } from 'react';
type Doc = {
  id: string;
  filename: string;
  mime_type: string;
  byte_size: number;
  status: string;
  progress: number;
  error_message?: string;
  created_at: string;
};
type Bot = { id: string; name: string };
type Source = { id: string; name: string; chatbot_id: string | null; document_count: string };
export default function KnowledgeManager({
  canImport,
  tenantId,
  documents: initial,
  bots,
  sources: initialSources
}: {
  canImport: boolean;
  tenantId: string;
  documents: Doc[];
  bots: Bot[];
  sources: Source[];
}) {
  const [documents, setDocuments] = useState(initial),
    [sources, setSources] = useState(initialSources),
    [query, setQuery] = useState(''),
    [file, setFile] = useState<File | null>(null),
    [bot, setBot] = useState(''),
    [sourceName, setSourceName] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [refreshing, setRefreshing] = useState(false);
  const call = async (path: string, method: string, body?: BodyInit | object) => {
    const form = body instanceof FormData;
    const init: RequestInit = {
      method,
      headers: form ? {} : body ? { 'content-type': 'application/json' } : {}
    };
    if (body) init.body = form ? body : JSON.stringify(body);
    const r = await tenantFetch(`/api/tenants/${tenantId}/${path}`, init);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error ?? 'Request failed');
    return data;
  };
  async function refresh() {
    const [d, s] = await Promise.all([call('documents', 'GET'), call('knowledge-sources', 'GET')]);
    setDocuments(d);
    setSources(s);
  }
  async function upload(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    try {
      const form = new FormData();
      form.set('file', file);
      if (bot) form.set('chatbotId', bot);
      await call('documents', 'POST', form);
      setFile(null);
      if (fileInput.current) fileInput.current.value = '';
      setMessage('Upload accepted and queued for processing.');
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Upload failed.');
    } finally {
      setBusy(false);
    }
  }
  async function action(id: string, path: string, method = 'POST') {
    if (method === 'DELETE' && !window.confirm('Delete this document and its indexed content?'))
      return;
    try {
      await call(`documents/${id}${path ? `/${path}` : ''}`, method);
      setMessage(
        path === 'retry'
          ? 'Retry queued.'
          : path === 'reindex'
            ? 'Re-index queued.'
            : 'Document deleted.'
      );
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Request failed.');
    }
  }
  async function createSource(e: React.FormEvent) {
    e.preventDefault();
    if (!sourceName.trim()) return;
    try {
      const source = await call('knowledge-sources', 'POST', {
        name: sourceName,
        chatbotId: bot || null
      });
      setSources([source, ...sources]);
      setSourceName('');
      setMessage('Knowledge source created.');
    } catch {
      setMessage('Unable to create knowledge source.');
    }
  }
  async function renameSource(source: Source) {
    const name = prompt('Knowledge source name', source.name)?.trim();
    if (!name || name === source.name) return;
    try {
      await call(`knowledge-sources/${source.id}`, 'PATCH', { name });
      setMessage('Knowledge source renamed.');
      await refresh();
    } catch {
      setMessage('Unable to rename knowledge source.');
    }
  }
  async function assignSource(source: Source, chatbotId: string) {
    if (
      !confirm(
        chatbotId
          ? 'Move this source to the selected assistant?'
          : 'Make this source available to every assistant in the workspace?'
      )
    )
      return;
    setBusy(true);
    try {
      const result = await call('knowledge-sources/' + source.id, 'PATCH', {
        name: source.name,
        chatbotId: chatbotId || null
      });
      setSources((rows) => rows.map((s) => (s.id === source.id ? { ...s, ...result } : s)));
      setMessage('Knowledge assignment saved.');
    } catch {
      setMessage('Unable to change the knowledge assignment.');
    } finally {
      setBusy(false);
    }
  }
  async function deleteSource(source: Source) {
    if (
      !confirm(
        `Delete knowledge source "${source.name}"? Its documents will no longer be available for retrieval.`
      )
    )
      return;
    try {
      await call(`knowledge-sources/${source.id}`, 'DELETE');
      setMessage('Knowledge source deleted.');
      await refresh();
    } catch {
      setMessage('Unable to delete knowledge source.');
    }
  }
  const visible = useMemo(
    () =>
      documents.filter(
        (d) =>
          d.filename.toLowerCase().includes(query.toLowerCase()) ||
          d.status.includes(query.toLowerCase())
      ),
    [documents, query]
  );
  return (
    <>
      <div className="library-intake">
        {' '}
        <form className="upload-module stack" onSubmit={upload}>
          <h2>Upload a document</h2>
          <label>
            Document file
            <input
              ref={fileInput}
              type="file"
              accept=".txt,.md,.markdown,.pdf,.docx,text/plain,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              required
            />
          </label>
          <label>
            Assign to chatbot
            <select value={bot} onChange={(e) => setBot(e.target.value)}>
              <option value="">Shared tenant knowledge</option>
              {bots.map((b) => (
                <option value={b.id} key={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
          <button disabled={busy}>{busy ? 'Uploading…' : 'Upload and queue indexing'}</button>
        </form>
        <form className="split source-form" onSubmit={createSource}>
          <h2>Group sources</h2>
          <label>
            New source name
            <input
              value={sourceName}
              onChange={(e) => setSourceName(e.target.value)}
              placeholder="New knowledge source name"
            />
          </label>
          <button>Create source</button>
        </form>
      </div>
      {canImport && <WebsiteImport tenantId={tenantId} bots={bots} refresh={refresh} />}
      {message && (
        <p className="notice" role="status">
          {message}
        </p>
      )}
      <section className="panel">
        <h2>Knowledge sources</h2>
        {sources.length ? (
          <div className="table">
            {sources.map((s) => (
              <div key={s.id}>
                <span>
                  <b>{s.name}</b>
                  <small>
                    {s.document_count} documents ·{' '}
                    {bots.find((b) => b.id === s.chatbot_id)?.name ?? 'Shared tenant knowledge'}
                  </small>
                </span>
                <section className="actions">
                  <label>
                    Assistant access
                    <select
                      value={s.chatbot_id ?? ''}
                      disabled={busy}
                      onChange={(e) => void assignSource(s, e.target.value)}
                    >
                      <option value="">Workspace assistants</option>
                      {bots.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button className="secondary" onClick={() => renameSource(s)}>
                    Rename
                  </button>
                  <button className="danger" onClick={() => deleteSource(s)}>
                    Delete source
                  </button>
                </section>
              </div>
            ))}
          </div>
        ) : (
          <p>No knowledge sources yet.</p>
        )}
      </section>
      <section className="panel">
        <header>
          <h2>Documents</h2>
          <button
            className="secondary"
            type="button"
            disabled={refreshing}
            onClick={async () => {
              setRefreshing(true);
              try {
                await refresh();
                setMessage('Document status refreshed.');
              } catch {
                setMessage('Could not refresh document status. Try again.');
              } finally {
                setRefreshing(false);
              }
            }}
          >
            {refreshing ? 'Refreshing…' : 'Refresh status'}
          </button>
        </header>
        <label>
          Search documents
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search filename or status"
          />
        </label>
        {visible.length ? (
          <div className="table">
            {visible.map((d) => (
              <div key={d.id}>
                <span>
                  <b>{d.filename}</b>
                  {['queued', 'extracting', 'chunking', 'embedding'].includes(d.status) && (
                    <progress
                      aria-label={d.filename + ' processing progress'}
                      max={100}
                      value={d.progress}
                    />
                  )}
                  <small>
                    {d.status} · {d.progress}% · {(d.byte_size / 1024).toFixed(1)} KB{' '}
                    {d.error_message ? `· ${d.error_message}` : ''}
                  </small>
                </span>
                <section className="actions">
                  {d.status === 'failed' && (
                    <button onClick={() => action(d.id, 'retry')}>Retry</button>
                  )}
                  <button onClick={() => action(d.id, 'reindex')}>Re-index</button>
                  <button className="danger" onClick={() => action(d.id, '', 'DELETE')}>
                    Delete document
                  </button>
                </section>
              </div>
            ))}
          </div>
        ) : (
          <p>
            {documents.length
              ? 'No documents match this search.'
              : 'No documents yet. Upload a file above to start indexing.'}
          </p>
        )}
      </section>
    </>
  );
}
