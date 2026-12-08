'use client';
import { useState } from 'react';
import { tenantFetch } from '../../../../../lib/tenant-fetch';
type Version = { revision: number; instructions: string; recorded_at: string };
type History = { versions: Version[]; next: number | null };
export default function Editor({ path, initial }: { path: string; initial: History }) {
  const [history, setHistory] = useState(initial),
    [value, setValue] = useState(initial.versions[0]?.instructions ?? ''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const current = history.versions[0];
  async function load(older = false) {
    const response = await tenantFetch(path + (older ? '?before=' + history.next : ''));
    if (!response.ok) throw new Error('Unable to read version history.');
    const page: History = await response.json();
    setHistory(older ? { ...page, versions: [...history.versions, ...page.versions] } : page);
    if (!older) setValue(page.versions[0]?.instructions ?? '');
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
    setNotice(restoreRevision ? 'Previous instructions restored.' : 'Instructions published.');
  }
  return (
    <>
      <section className="panel">
        <h2>Published instructions {current && '· v' + current.revision}</h2>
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
          <button disabled={busy || !current || value.trim() === current.instructions}>
            Publish changes
          </button>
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
            {v.revision !== current?.revision && (
              <button
                disabled={busy}
                onClick={() => {
                  if (confirm('Publish the instructions from version ' + v.revision + '?'))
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
