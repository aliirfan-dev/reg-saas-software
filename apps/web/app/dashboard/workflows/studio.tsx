'use client';
import { useState, useRef } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';
type Flow = {
  id: string;
  name: string;
  state: string;
  revision: number;
  steps: unknown[];
  trigger_kind: string;
  interval_minutes: number | null;
};
type Data = {
  flows: Flow[];
  bots: { id: string; name: string; is_active: boolean; allow_workflow_rag: boolean }[];
  runs: {
    id: string;
    name: string;
    state: string;
    step: number;
    error: string | null;
    result: { answer?: string } | null;
    history: unknown[] | null;
  }[];
};
const empty = '[\n  {"kind":"approval"},\n  {"kind":"finish"}\n]';
export default function Studio({ path, initial }: { path: string; initial: Data }) {
  const [data, setData] = useState(initial),
    [editing, setEditing] = useState<Flow | null>(null),
    [name, setName] = useState(''),
    [steps, setSteps] = useState(empty),
    [trigger, setTrigger] = useState('manual'),
    [minutes, setMinutes] = useState(60),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const request = useRef({ payload: '', id: '' });
  function edit(flow: Flow | null, copy = false) {
    setEditing(copy ? null : flow);
    setName(flow ? flow.name + (copy ? ' copy' : '') : '');
    setSteps(flow ? JSON.stringify(flow.steps, null, 2) : empty);
    setTrigger(flow?.trigger_kind ?? 'manual');
    setMinutes(flow?.interval_minutes ?? 60);
  }
  async function send(op: string, body?: unknown) {
    const r = await tenantFetch(
      path + (op ? '/' + op : ''),
      body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
          }
    );
    if (!r.ok)
      throw new Error(
        r.status === 409
          ? 'The workflow changed or reached its execution limit. Refresh and check the current state.'
          : 'Request rejected. Check the definition and assistant permissions.'
      );
    return r.json();
  }
  async function act(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      setData(await send(''));
      setNotice('Workspace updated.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setBusy(false);
    }
  }
  const manage = (id: string, action: string) =>
    void act(async () => {
      await send('manage', { id, action });
    });
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <section className="panel">
        <h2>Assistant permissions</h2>
        <p>
          Allow an active assistant to answer workflow questions using its existing knowledge and
          tenant quota.
        </p>
        {!data.bots.length && <p>Create a chatbot to use an agent step.</p>}
        {data.bots.map((b) => (
          <label key={b.id}>
            <input
              type="checkbox"
              disabled={busy || (!b.is_active && !b.allow_workflow_rag)}
              checked={b.allow_workflow_rag}
              onChange={(e) => {
                const allow = e.target.checked;
                void act(async () => {
                  await send('access', { id: b.id, allow });
                });
              }}
            />
            {b.name} <code>{b.id}</code>
          </label>
        ))}
      </section>
      <section className="panel">
        <h2>{editing ? 'Edit workflow' : 'New workflow'}</h2>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              const parsed = JSON.parse(steps);
              await send('save', {
                ...(editing ? { id: editing.id } : {}),
                expected: editing?.revision ?? 0,
                name,
                trigger,
                ...(trigger === 'interval' ? { minutes } : {}),
                steps: parsed
              });
              edit(null);
            });
          }}
        >
          <label>
            Name
            <input
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            Trigger
            <select value={trigger} onChange={(e) => setTrigger(e.target.value)}>
              <option value="manual">Manual</option>
              <option value="interval">Time interval</option>
              <option value="support.opened">Support ticket opened</option>
            </select>
          </label>
          {trigger === 'interval' && (
            <label>
              Interval in minutes
              <input
                type="number"
                min={15}
                max={43200}
                required
                value={minutes}
                onChange={(e) => setMinutes(Number(e.target.value))}
              />
            </label>
          )}
          <label>
            Execution steps (JSON)
            <textarea
              rows={8}
              required
              maxLength={8192}
              value={steps}
              onChange={(e) => setSteps(e.target.value)}
            />
          </label>
          <details>
            <summary>Supported steps</summary>
            <pre style={{ whiteSpace: 'pre-wrap' }}>
              {[
                '{"kind":"agent","bot":"assistant UUID","context":"question"}',
                '{"kind":"agent","bot":"specialist UUID","context":"previous"}',
                '{"kind":"branch","contains":"refund","otherwise":3}',
                '{"kind":"delay","seconds":60}',
                '{"kind":"approval"}',
                '{"kind":"finish"}'
              ].join('\n')}
            </pre>
            <p>
              Use up to 12 steps. Branch targets are forward, zero-based indexes. Each assistant may
              appear once. Saving pauses automatic triggers until you enable the workflow.
            </p>
          </details>
          <button disabled={busy}>Save version</button>
          {editing && (
            <button type="button" onClick={() => edit(null)}>
              Cancel editing
            </button>
          )}
        </form>
      </section>
      <section className="panel">
        <h2>Workflows</h2>
        {!data.flows.length && <p>No workflows yet.</p>}
        {data.flows.map((f) => (
          <article key={f.id}>
            <h3>{f.name}</h3>
            <p>
              {f.state} · version {f.revision}
            </p>
            <button onClick={() => edit(f, true)}>Duplicate</button>
            {f.state !== 'archived' && (
              <>
                <button onClick={() => edit(f)}>Edit</button>
                <button
                  disabled={busy}
                  onClick={() => manage(f.id, f.state === 'active' ? 'paused' : 'active')}
                >
                  {f.state === 'active' ? 'Pause' : 'Enable'}
                </button>
                <button
                  disabled={busy}
                  onClick={() => {
                    if (confirm('Archive this workflow and cancel its unfinished runs?'))
                      manage(f.id, 'archived');
                  }}
                >
                  Archive
                </button>
              </>
            )}
            {f.state === 'active' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const question = String(new FormData(e.currentTarget).get('question'));
                  const payload = JSON.stringify([f.id, question]);
                  if (request.current.payload !== payload)
                    request.current = { payload, id: crypto.randomUUID() };
                  void act(async () => {
                    await send('run', { id: f.id, question, requestId: request.current.id });
                    request.current.payload = '';
                  });
                }}
              >
                <label>
                  Task
                  <input name="question" maxLength={2000} required />
                </label>
                <button disabled={busy}>Queue run</button>
              </form>
            )}
          </article>
        ))}
      </section>
      <section className="panel">
        <h2>Recent executions</h2>
        <button disabled={busy} onClick={() => void act(async () => {})}>
          Refresh status
        </button>
        {!data.runs.length && <p>No executions yet.</p>}
        {data.runs.map((r) => (
          <article key={r.id}>
            <h3>{r.name}</h3>
            <p>
              {r.state} · step {r.step + 1} {r.error}
            </p>
            {r.result?.answer && <p>{r.result.answer}</p>}
            {r.history && (
              <details>
                <summary>Execution history</summary>
                <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  {JSON.stringify(r.history, null, 2)}
                </pre>
              </details>
            )}
            {r.state === 'approval' && (
              <button disabled={busy} onClick={() => manage(r.id, 'approve')}>
                Approve next step
              </button>
            )}
            {['approval', 'queued', 'calling'].includes(r.state) && (
              <button disabled={busy} onClick={() => manage(r.id, 'cancel')}>
                Cancel run
              </button>
            )}
          </article>
        ))}
      </section>
    </>
  );
}
