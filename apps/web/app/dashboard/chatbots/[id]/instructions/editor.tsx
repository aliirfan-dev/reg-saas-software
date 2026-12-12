'use client';
import { useState } from 'react';
import { tenantFetch } from '../../../../../lib/tenant-fetch';
type Version = {
  revision: number;
  instructions: string;
  recorded_at: string;
  configuration: {
    welcomeMessage: string;
    language: string;
    responseStyle: string;
    workspaceMemoryEnabled: boolean;
    personalMemoryEnabled: boolean;
    autoMemoryCaptureEnabled: boolean;
  } | null;
  chat_provider: string | null;
};
type Draft = { revision: number; instructions: string; updated_at: string };
type History = { versions: Version[]; next: number | null; draft: Draft | null };
export default function Editor({ path, initial }: { path: string; initial: History }) {
  const [history, setHistory] = useState(initial),
    [value, setValue] = useState(
      initial.draft?.instructions ?? initial.versions[0]?.instructions ?? ''
    ),
    [draftRevision, setDraftRevision] = useState(initial.draft?.revision ?? 0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const current = history.versions[0];
  async function load(older = false) {
    const response = await tenantFetch(path + (older ? '?before=' + history.next : ''));
    if (!response.ok) throw new Error('Unable to read version history.');
    const page: History = await response.json();
    setHistory(
      older
        ? { ...page, draft: history.draft, versions: [...history.versions, ...page.versions] }
        : page
    );
    if (!older) {
      setDraftRevision(page.draft?.revision ?? 0);
      setValue(page.draft?.instructions ?? page.versions[0]?.instructions ?? '');
    }
  }
  async function action(op: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await op();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setBusy(false);
    }
  }
  async function publish(restoreRevision?: number) {
    if (!current) return;
    const response = await tenantFetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: current.revision,
        ...(restoreRevision ? { restoreRevision } : { instructions: value })
      })
    });
    if (response.status === 409)
      throw new Error(
        'Another editor published a change. Copy any edits you need, then reload the latest instructions.'
      );
    if (!response.ok) throw new Error('Unable to publish these instructions.');
    await load();
    setNotice(restoreRevision ? 'Previous assistant version restored.' : 'Instructions published.');
  }
  async function saveDraft() {
    const response = await tenantFetch(path + '/draft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: draftRevision, instructions: value })
    });
    if (response.status === 409)
      throw new Error(
        'This draft changed in another session. Reload the latest draft before saving.'
      );
    if (!response.ok) throw new Error('Unable to save this draft.');
    const saved: Draft = await response.json();
    setDraftRevision(saved.revision);
    setHistory((current) => ({ ...current, draft: saved }));
    setNotice('Draft saved. It is private to your workspace owner account until published.');
  }
  return (
    <>
      <section className="panel">
        <h2>Instruction draft {current && '· published v' + current.revision}</h2>
        <p>
          Drafts are saved privately for this owner and never affect chatbot responses until you
          publish them.
        </p>
        {history.draft && (
          <p>
            Saved draft v{history.draft.revision} ·{' '}
            {new Date(history.draft.updated_at).toLocaleString()}
          </p>
        )}
        <form
          className="botform"
          onSubmit={(e) => {
            e.preventDefault();
            void action(() => publish());
          }}
        >
          <label>
            Instructions
            <textarea
              rows={8}
              value={value}
              maxLength={8000}
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
          <div className="inline-actions">
            <button
              type="button"
              disabled={busy || !current}
              onClick={() => void action(saveDraft)}
            >
              Save draft
            </button>
            <button disabled={busy || !current || value.trim() === current.instructions}>
              Publish changes
            </button>
          </div>
        </form>
        {error && (
          <p role="alert">
            {error}{' '}
            <button disabled={busy} onClick={() => void action(() => load())}>
              Reload latest
            </button>
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
      </section>
      <section className="panel">
        <h2>Version history</h2>
        {history.versions.map((v) => (
          <details key={v.revision}>
            <summary>
              Version {v.revision} · {new Date(v.recorded_at).toISOString().slice(0, 10)}
            </summary>
            <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {v.instructions || 'No custom instructions.'}
            </p>
            {v.configuration ? (
              <dl>
                <dt>Chat model</dt>
                <dd>{v.chat_provider ?? 'Provider unavailable'}</dd>
                <dt>Language and response style</dt>
                <dd>
                  {v.configuration.language} · {v.configuration.responseStyle}
                </dd>
                <dt>Welcome message</dt>
                <dd>{v.configuration.welcomeMessage}</dd>
                <dt>Memory</dt>
                <dd>
                  Workspace {v.configuration.workspaceMemoryEnabled ? 'on' : 'off'} · Personal{' '}
                  {v.configuration.personalMemoryEnabled ? 'on' : 'off'} · Automatic capture{' '}
                  {v.configuration.autoMemoryCaptureEnabled ? 'on' : 'off'}
                </dd>
              </dl>
            ) : (
              <p>This legacy revision contains instructions only; other settings are preserved.</p>
            )}
            {v.revision !== current?.revision && (
              <button
                disabled={busy}
                onClick={() => {
                  const detail = v.configuration
                    ? 'the full assistant configuration'
                    : 'the instructions only';
                  if (confirm('Restore ' + detail + ' from version ' + v.revision + '?'))
                    void action(() => publish(v.revision));
                }}
              >
                Restore version {v.revision}
              </button>
            )}
          </details>
        ))}
        {history.next && (
          <button disabled={busy} onClick={() => void action(() => load(true))}>
            Older versions
          </button>
        )}
      </section>
    </>
  );
}
