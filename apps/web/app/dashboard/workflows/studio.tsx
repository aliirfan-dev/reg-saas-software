'use client';
import { useState, useRef } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';
import {
  insertWorkflowStep,
  moveWorkflowStep,
  removeWorkflowStep,
  type WorkflowStep
} from './workflow-editor';

type Flow = {
  id: string;
  name: string;
  state: string;
  revision: number;
  steps: WorkflowStep[];
  trigger_kind: string;
  interval_minutes: number | null;
};
type Bot = {
  id: string;
  name: string;
  is_active: boolean;
  allow_workflow_rag: boolean;
  workflow_approval_required: boolean;
};
type Data = {
  flows: Flow[];
  bots: Bot[];
  runs: {
    id: string;
    name: string;
    state: string;
    step: number;
    error: string | null;
    result: { answer?: string } | null;
    revision: number;
    created_at: string;
    approval_revision: string | null;
    pending_input: string | null;
    current_step: WorkflowStep | null;
    history:
      | {
          step: number;
          kind: string;
          detail: {
            bot?: string;
            revision?: string;
            status?: string;
            next?: number;
            sources?: string[];
          };
        }[]
      | null;
    provider_requests: number;
    recorded_tokens: string;
    estimated_cost_micros: string;
    average_latency_ms: number | null;
    latency_samples: number;
    provider_failures: number;
  }[];
};
const empty: WorkflowStep[] = [{ kind: 'approval' }, { kind: 'finish' }];
const labels: Record<WorkflowStep['kind'], string> = {
  agent: 'Assistant',
  branch: 'Condition',
  approval: 'Owner approval',
  delay: 'Wait',
  finish: 'Finish'
};

export default function Studio({ path, initial }: { path: string; initial: Data }) {
  const [data, setData] = useState(initial),
    [editing, setEditing] = useState<Flow | null>(null),
    [name, setName] = useState(''),
    [steps, setSteps] = useState<WorkflowStep[]>(empty),
    [trigger, setTrigger] = useState('manual'),
    [minutes, setMinutes] = useState(60),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const request = useRef({ payload: '', id: '' });
  const eligibleBots = data.bots.filter((bot) => bot.is_active && bot.allow_workflow_rag);
  const usedBots = new Set(steps.flatMap((step) => (step.kind === 'agent' ? [step.bot] : [])));
  const availableBots = eligibleBots.filter((bot) => !usedBots.has(bot.id));

  function edit(flow: Flow | null, copy = false) {
    setEditing(copy ? null : flow);
    setName(flow ? flow.name + (copy ? ' copy' : '') : '');
    setSteps(flow ? structuredClone(flow.steps) : structuredClone(empty));
    setTrigger(flow?.trigger_kind ?? 'manual');
    setMinutes(flow?.interval_minutes ?? 60);
    setError('');
    setNotice('');
  }
  function updateStep(index: number, step: WorkflowStep) {
    setSteps((current) => current.map((value, position) => (position === index ? step : value)));
  }
  function addStep(kind: 'agent' | 'branch' | 'delay' | 'approval') {
    const step: WorkflowStep =
      kind === 'agent'
        ? { kind, bot: availableBots[0]?.id ?? '', context: 'question' }
        : kind === 'branch'
          ? { kind, contains: '', otherwise: steps.length }
          : kind === 'delay'
            ? { kind, seconds: 60 }
            : { kind };
    setSteps((current) => insertWorkflowStep(current, step));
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
    if (!r.ok) {
      const response = (await r.json().catch(() => ({}))) as { error?: unknown };
      const code =
        typeof response.error === 'string' && /^[A-Z_]+$/.test(response.error)
          ? ` (${response.error})`
          : '';
      throw new Error(
        r.status === 409
          ? 'The workflow changed or reached its execution limit. Refresh and check the current state.'
          : `Request rejected${code}. Check the definition and assistant permissions.`
      );
    }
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
        {!data.bots.length && <p>Create a chatbot to use an assistant step.</p>}
        {data.bots.map((bot) => (
          <label key={bot.id} className="stack">
            {bot.name} {bot.is_active ? '' : '(disabled)'}
            <select
              disabled={busy || !bot.is_active}
              value={
                !bot.allow_workflow_rag
                  ? 'deny'
                  : bot.workflow_approval_required
                    ? 'review'
                    : 'allow'
              }
              onChange={(event) => {
                const mode = event.target.value;
                void act(async () => {
                  await send('access', {
                    id: bot.id,
                    allow: mode !== 'deny',
                    requireApproval: mode === 'review'
                  });
                });
              }}
            >
              <option value="deny">Block workflow calls</option>
              <option value="review">Require owner approval for each assistant step</option>
              <option value="allow">Allow workflow calls without an extra approval</option>
            </select>
          </label>
        ))}
      </section>
      <section className="panel">
        <h2>{editing ? 'Edit workflow' : 'New workflow'}</h2>
        <p>Build a bounded sequence. Saving creates a paused version that must be reviewed.</p>
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void act(async () => {
              await send('save', {
                ...(editing ? { id: editing.id } : {}),
                expected: editing?.revision ?? 0,
                name,
                trigger,
                ...(trigger === 'interval' ? { minutes } : {}),
                steps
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
          <fieldset className="workflow-builder">
            <legend>Workflow steps</legend>
            <ol className="workflow-graph">
              {steps.map((step, index) => (
                <li key={`${index}-${step.kind}`} className="workflow-node">
                  <article>
                    <header className="workflow-node-heading">
                      <span>Step {index + 1}</span>
                      <strong>{labels[step.kind]}</strong>
                      {step.kind !== 'finish' && (
                        <div className="workflow-node-actions">
                          <button
                            type="button"
                            className="secondary"
                            aria-label={`Move step ${index + 1} earlier`}
                            disabled={busy || moveWorkflowStep(steps, index, -1) === steps}
                            onClick={() =>
                              setSteps((current) => moveWorkflowStep(current, index, -1))
                            }
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            aria-label={`Move step ${index + 1} later`}
                            disabled={busy || moveWorkflowStep(steps, index, 1) === steps}
                            onClick={() =>
                              setSteps((current) => moveWorkflowStep(current, index, 1))
                            }
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            className="danger"
                            disabled={busy}
                            onClick={() =>
                              setSteps((current) => removeWorkflowStep(current, index))
                            }
                          >
                            Remove
                          </button>
                        </div>
                      )}
                    </header>
                    {step.kind === 'agent' && (
                      <div className="workflow-node-fields">
                        <label>
                          Authorized assistant
                          <select
                            required
                            value={step.bot}
                            onChange={(event) =>
                              updateStep(index, { ...step, bot: event.target.value })
                            }
                          >
                            {!eligibleBots.some((bot) => bot.id === step.bot) && (
                              <option value="">Choose an authorized assistant</option>
                            )}
                            {eligibleBots.map((bot) => (
                              <option key={bot.id} value={bot.id}>
                                {bot.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          Context
                          <select
                            value={step.context}
                            onChange={(event) =>
                              updateStep(index, {
                                ...step,
                                context: event.target.value as 'question' | 'previous'
                              })
                            }
                          >
                            <option value="question">Original question</option>
                            <option value="previous">Previous assistant result</option>
                          </select>
                        </label>
                      </div>
                    )}
                    {step.kind === 'branch' && (
                      <div className="workflow-node-fields">
                        <label>
                          Continue when the text contains
                          <input
                            required
                            maxLength={120}
                            value={step.contains}
                            onChange={(event) =>
                              updateStep(index, { ...step, contains: event.target.value })
                            }
                          />
                        </label>
                        <label>
                          Otherwise continue to
                          <select
                            value={step.otherwise}
                            onChange={(event) =>
                              updateStep(index, { ...step, otherwise: Number(event.target.value) })
                            }
                          >
                            {steps.slice(index + 1).map((target, offset) => {
                              const targetIndex = index + 1 + offset;
                              return (
                                <option key={targetIndex} value={targetIndex}>
                                  Step {targetIndex + 1}: {labels[target.kind]}
                                </option>
                              );
                            })}
                          </select>
                        </label>
                      </div>
                    )}
                    {step.kind === 'delay' && (
                      <label>
                        Wait seconds (1–3600)
                        <input
                          type="number"
                          required
                          min={1}
                          max={3600}
                          value={step.seconds}
                          onChange={(event) =>
                            updateStep(index, { ...step, seconds: Number(event.target.value) })
                          }
                        />
                      </label>
                    )}
                    {step.kind === 'approval' && (
                      <p>An owner must approve before the next step can run.</p>
                    )}
                    {step.kind === 'finish' && <p>Execution ends here.</p>}
                  </article>
                </li>
              ))}
            </ol>
            <div className="workflow-add" aria-label="Add workflow step">
              <button
                type="button"
                disabled={busy || steps.length >= 12}
                onClick={() => addStep('agent')}
              >
                Add assistant
              </button>
              <button
                type="button"
                disabled={busy || steps.length >= 12}
                onClick={() => addStep('branch')}
              >
                Add condition
              </button>
              <button
                type="button"
                disabled={busy || steps.length >= 12}
                onClick={() => addStep('delay')}
              >
                Add wait
              </button>
              <button
                type="button"
                disabled={busy || steps.length >= 12}
                onClick={() => addStep('approval')}
              >
                Add approval
              </button>
            </div>
            <p className="workflow-hint">
              Up to 12 steps; branch destinations must point forward. Assistants run once per
              workflow and use the workspace’s configured quota.
            </p>
          </fieldset>
          <button disabled={busy || steps.length < 1 || steps.length > 12}>
            {busy ? 'Saving…' : 'Save paused version'}
          </button>
          {editing && (
            <button type="button" className="secondary" disabled={busy} onClick={() => edit(null)}>
              Cancel editing
            </button>
          )}
        </form>
      </section>
      <section className="panel">
        <h2>Workflows</h2>
        {!data.flows.length && <p>No workflows yet.</p>}
        {data.flows.map((flow) => (
          <article key={flow.id} className="workflow-summary">
            <h3>{flow.name}</h3>
            <p>
              {flow.state} · version {flow.revision}
            </p>
            <button className="secondary" onClick={() => edit(flow, true)}>
              Duplicate
            </button>
            {flow.state === 'archived' && (
              <button disabled={busy} onClick={() => manage(flow.id, 'restore')}>
                Restore as paused
              </button>
            )}
            {flow.state !== 'archived' && (
              <>
                <button className="secondary" onClick={() => edit(flow)}>
                  Edit
                </button>
                <button
                  disabled={busy}
                  onClick={() => manage(flow.id, flow.state === 'active' ? 'paused' : 'active')}
                >
                  {flow.state === 'active' ? 'Pause' : 'Enable'}
                </button>
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() => {
                    if (confirm('Archive this workflow and cancel its unfinished runs?'))
                      manage(flow.id, 'archived');
                  }}
                >
                  Archive
                </button>
              </>
            )}
            {flow.state === 'active' && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const question = String(new FormData(event.currentTarget).get('question'));
                  const payload = JSON.stringify([flow.id, question]);
                  if (request.current.payload !== payload)
                    request.current = { payload, id: crypto.randomUUID() };
                  void act(async () => {
                    await send('run', { id: flow.id, question, requestId: request.current.id });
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
      <section className="panel" id="recent-executions">
        <h2>Recent executions</h2>
        <button className="secondary" disabled={busy} onClick={() => void act(async () => {})}>
          Refresh status
        </button>
        {!data.runs.length && <p>No executions yet.</p>}
        {data.runs.map((run) => (
          <article key={run.id} className="workflow-summary">
            <h3>{run.name}</h3>
            <p>
              {run.state}
              {run.state !== 'done' && ` · step ${run.step + 1}`} · version {run.revision} ·{' '}
              {new Date(run.created_at).toLocaleString('en-US', { timeZone: 'UTC' })} UTC
            </p>
            {run.error && (
              <p className="error">
                {run.error} ·{' '}
                {run.error === 'CALL_OUTCOME_UNKNOWN'
                  ? 'Check provider usage before resubmitting. A charge may already exist.'
                  : run.error === 'AGENT_ACCESS_REVOKED'
                    ? 'Review the assistant’s active status and workflow permission.'
                    : run.error === 'PROVIDER_RATE_LIMITED'
                      ? 'Check provider rate limits and retry status.'
                      : 'Review assistant configuration, owner access and usage limits.'}
              </p>
            )}
            <div className="analytics-grid" aria-label="Execution usage metrics">
              <p>{run.provider_requests} provider requests</p>
              <p>{Number(run.recorded_tokens).toLocaleString()} recorded tokens</p>
              <p>
                {run.average_latency_ms === null
                  ? 'Latency unavailable'
                  : `${Math.round(run.average_latency_ms)} ms average · ${run.latency_samples} measured calls`}
              </p>
              <p>
                {Number(run.estimated_cost_micros) > 0
                  ? `${Number(run.estimated_cost_micros).toLocaleString()} recorded cost estimate · micros`
                  : 'Provider cost estimate unavailable'}
              </p>
              <p>
                {run.provider_failures} provider{' '}
                {run.provider_failures === 1 ? 'failure' : 'failures'}
              </p>
            </div>
            {run.result?.answer && <p>{run.result.answer}</p>}
            {run.history && (
              <details>
                <summary>Execution history</summary>
                <ol>
                  {run.history.map(({ step, kind, detail }) => (
                    <li key={step}>
                      Step {step + 1} · {kind}
                      {detail.bot && (
                        <>
                          {' '}
                          · {data.bots.find((b) => b.id === detail.bot)?.name ?? detail.bot}{' '}
                          {detail.revision && `v${detail.revision}`} · {detail.status}
                        </>
                      )}
                      {detail.next !== undefined &&
                        kind !== 'finish' &&
                        ` → step ${detail.next + 1}`}
                      {detail.sources?.length ? (
                        <details>
                          <summary>Source chunk IDs</summary>
                          {detail.sources.map((id) => (
                            <p key={id}>{id}</p>
                          ))}
                        </details>
                      ) : null}
                    </li>
                  ))}
                </ol>
              </details>
            )}
            {run.state === 'approval' && (
              <div>
                <p>Task for review</p>
                <blockquote>{run.pending_input}</blockquote>
                {run.current_step?.kind === 'agent' && (
                  <p>
                    Assistant{' '}
                    {data.bots.find((b) => b.id === (run.current_step as { bot: string }).bot)
                      ?.name ?? 'unavailable'}{' '}
                    · revision {run.approval_revision} ·{' '}
                    {run.current_step.context === 'previous'
                      ? 'Include the previous result'
                      : 'Original question'}
                  </p>
                )}
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await send('manage', {
                        id: run.id,
                        action: 'approve',
                        expectedStep: run.step,
                        approvalRevision: run.approval_revision ?? undefined
                      });
                    })
                  }
                >
                  {run.approval_revision ? 'Approve assistant call' : 'Approve next step'}
                </button>
              </div>
            )}
            {['approval', 'queued', 'calling'].includes(run.state) && (
              <button
                className="secondary"
                disabled={busy}
                onClick={() => manage(run.id, 'cancel')}
              >
                Cancel run
              </button>
            )}
          </article>
        ))}
      </section>
    </>
  );
}
