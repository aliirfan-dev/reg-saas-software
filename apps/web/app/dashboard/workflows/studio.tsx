'use client';
import { useState, useRef } from 'react';
import { tenantFetch } from '../../../lib/tenant-fetch';
import {
  insertWorkflowStep,
  moveWorkflowStep,
  removeWorkflowStep,
  type Check,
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
            queued?: number;
            sources?: string[];
            evaluation?: {
              passed: boolean;
              expected: Check;
              answerMatched?: boolean;
              sourceRank?: number | null;
            };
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
  signal: 'Signed notification',
  approval: 'Owner approval',
  delay: 'Wait',
  finish: 'Finish'
};

function TestFields({ check, change }: { check: Check; change: (next: Check) => void }) {
  return (
    <>
      <label>
        Saved question
        <textarea
          required
          name="testPrompt"
          maxLength={2000}
          value={check.question}
          onChange={(e) => change({ ...check, question: e.target.value })}
        />
      </label>
      <label>
        Expected result
        <select
          value={check.kind}
          onChange={(e) =>
            change(
              e.target.value === 'answered'
                ? { kind: 'answered', question: check.question, contains: '' }
                : { kind: 'no_context', question: check.question }
            )
          }
        >
          <option value="answered">Answer with sources</option>
          <option value="no_context">No relevant context</option>
        </select>
      </label>
      {check.kind === 'answered' && (
        <>
          <label>
            Answer must contain
            <input
              required
              name="expectedText"
              maxLength={200}
              value={check.contains}
              onChange={(e) => change({ ...check, contains: e.target.value })}
            />
          </label>
          <label>
            Exact source filename (optional)
            <input
              name="expectedSource"
              maxLength={255}
              value={check.filename ?? ''}
              onChange={(e) =>
                change(
                  e.target.value
                    ? { ...check, filename: e.target.value }
                    : { kind: 'answered', question: check.question, contains: check.contains }
                )
              }
            />
          </label>
        </>
      )}
    </>
  );
}
function scenario(steps: WorkflowStep[]) {
  return steps[0]?.kind === 'agent' ? steps[0].check : undefined;
}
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
  const [selection, setSelection] = useState<Record<string, number>>({}),
    [batchIds, setBatchIds] = useState<string[]>([]);
  const batch = useRef({ payload: '', id: '' });
  const tests = data.flows.filter((f) => f.state === 'active' && scenario(f.steps));
  const selected = tests
    .filter((f) => selection[f.id] === f.revision)
    .map(({ id, revision }) => ({ id, revision }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const results = data.runs.filter((run) => batchIds.includes(run.id));
  const passed = results.filter(
    (run) => run.history?.[0]?.detail.evaluation?.passed && run.state === 'done'
  ).length;
  const failed = results.filter((run) => run.state === 'failed').length;
  const request = useRef({ payload: '', id: '' });
  const eligibleBots = data.bots.filter((bot) => bot.is_active && bot.allow_workflow_rag);
  const usedBots = new Set(steps.flatMap((step) => (step.kind === 'agent' ? [step.bot] : [])));
  const availableBots = eligibleBots.filter((bot) => !usedBots.has(bot.id));
  const testing = !!scenario(steps);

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
  function addStep(kind: 'agent' | 'branch' | 'delay' | 'approval' | 'signal') {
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
        <h2>{testing ? 'Retrieval test' : editing ? 'Edit workflow' : 'New workflow'}</h2>
        {testing ? (
          <p>
            Save a manual check against indexed documents without memories. Matching ignores case
            and repeated whitespace. Each run uses workspace quota and may incur provider charges.
          </p>
        ) : (
          <>
            <p>Build a bounded sequence. Saving creates a paused version that must be reviewed.</p>
            {!editing && (
              <button
                className="secondary"
                disabled={busy || !eligibleBots.length}
                onClick={() => {
                  if (
                    (name ||
                      JSON.stringify(steps) !== JSON.stringify(empty) ||
                      trigger !== 'manual') &&
                    !confirm('Discard this unsaved workflow and start a retrieval test?')
                  )
                    return;
                  edit(null);
                  setSteps([
                    {
                      kind: 'agent',
                      bot: eligibleBots[0]!.id,
                      context: 'question',
                      check: { kind: 'answered', question: '', contains: '' }
                    },
                    { kind: 'finish' }
                  ]);
                }}
              >
                New retrieval test
              </button>
            )}
            {!editing && !eligibleBots.length && (
              <p>Authorize an assistant above to create a retrieval test.</p>
            )}
          </>
        )}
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
            <select disabled={testing} value={trigger} onChange={(e) => setTrigger(e.target.value)}>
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
                      {!testing && step.kind !== 'finish' && (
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
                        {step.check ? (
                          <TestFields
                            check={step.check}
                            change={(check) => updateStep(index, { ...step, check })}
                          />
                        ) : (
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
                        )}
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
                    {step.kind === 'signal' && (
                      <p>
                        Queue a signed run.signal event for every enabled subscriber in this
                        workspace. Only event and run identifiers with the timestamp are sent.
                        Without a subscription the run stops. Delivery is asynchronous.
                      </p>
                    )}
                    {step.kind === 'approval' && (
                      <p>An owner must approve before the next step can run.</p>
                    )}
                    {step.kind === 'finish' && <p>Execution ends here.</p>}
                  </article>
                </li>
              ))}
            </ol>
            {!testing && (
              <>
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
                  <button
                    type="button"
                    disabled={
                      busy || steps.length >= 12 || steps.some((step) => step.kind === 'signal')
                    }
                    onClick={() => addStep('signal')}
                  >
                    Add signed notification
                  </button>
                </div>
                <p className="workflow-hint">
                  Up to 12 steps; branch destinations must point forward. Assistants run once per
                  workflow and use the workspace’s configured quota.
                </p>
              </>
            )}
          </fieldset>
          <button disabled={busy || steps.length < 1 || steps.length > 12}>
            {busy ? 'Saving…' : 'Save paused version'}
          </button>
          {(editing || testing) && (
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
          <article key={flow.id + '-' + flow.revision} className="workflow-summary">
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
                  const payload = JSON.stringify([flow.id, flow.revision, question]);
                  if (request.current.payload !== payload)
                    request.current = { payload, id: crypto.randomUUID() };
                  void act(async () => {
                    await send('run', {
                      id: flow.id,
                      question,
                      requestId: request.current.id,
                      expectedRevision: flow.revision
                    });
                    request.current.payload = '';
                  });
                }}
              >
                <label>
                  Task
                  {scenario(flow.steps) ? (
                    <textarea name="question" readOnly value={scenario(flow.steps)?.question} />
                  ) : (
                    <input name="question" maxLength={2000} required />
                  )}
                </label>
                {scenario(flow.steps) && (
                  <p>Uses workspace quota and may incur provider charges.</p>
                )}
                <button disabled={busy}>
                  {scenario(flow.steps) ? 'Run retrieval test' : 'Queue run'}
                </button>
              </form>
            )}
          </article>
        ))}
      </section>
      {tests.length >= 2 && (
        <section className="panel stack" id="evaluation-batch">
          <h2>Run a retrieval test batch</h2>
          <p>
            Select 2 to 10 active tests. Each test uses workspace quota and may incur provider
            charges. Required approvals still apply.
          </p>
          {tests.map((f) => {
            const checked = selection[f.id] === f.revision;
            return (
              <label key={f.id}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={busy || (!checked && selected.length >= 10)}
                  onChange={() => setSelection({ ...selection, [f.id]: checked ? 0 : f.revision })}
                />
                {f.name} · version {f.revision}
              </label>
            );
          })}
          <button
            type="button"
            disabled={busy || selected.length < 2}
            onClick={() => {
              if (!confirm('Queue ' + selected.length + ' retrieval tests with workspace quota?'))
                return;
              void act(async () => {
                const payload = JSON.stringify(selected);
                if (batch.current.payload !== payload)
                  batch.current = { payload, id: crypto.randomUUID() };
                const result = await send('batch', {
                  requestId: batch.current.id,
                  cases: selected
                });
                setBatchIds(result.runs.map((r: { id: string }) => r.id));
                batch.current.payload = '';
                setSelection({});
              });
            }}
          >
            Queue selected tests
          </button>
          {batchIds.length > 0 && (
            <p role="status">
              Submitted {batchIds.length} tests. Visible results: {passed} passed, {failed} failed.
              Follow the marked runs under Recent executions. Only the latest 30 runs are shown.
            </p>
          )}
        </section>
      )}
      <section className="panel" id="recent-executions">
        <h2>Recent executions</h2>
        <button className="secondary" disabled={busy} onClick={() => void act(async () => {})}>
          Refresh status
        </button>
        {!data.runs.length && <p>No executions yet.</p>}
        {data.runs.map((run) => (
          <article key={run.id} className="workflow-summary">
            <h3>{run.name}</h3>
            {batchIds.includes(run.id) && <strong>Selected batch</strong>}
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
            {run.history?.map(({ step, detail }) => {
              const score = detail.evaluation;
              if (!score) return null;
              const target = score.expected;
              return (
                <div key={step}>
                  <strong>Retrieval check {score.passed ? 'passed' : 'failed'}</strong>
                  <p>{target.question}</p>
                  <p>
                    Expected {target.kind === 'answered' ? 'a sourced answer' : 'no context'} ·
                    received {detail.status}
                  </p>
                  {target.kind === 'answered' && (
                    <>
                      <p>
                        “{target.contains}” {score.answerMatched ? 'matched' : 'missing'}
                      </p>
                      {target.filename && (
                        <p>
                          {target.filename} ·{' '}
                          {score.sourceRank ? 'rank ' + score.sourceRank : 'not retrieved'}
                        </p>
                      )}
                    </>
                  )}
                </div>
              );
            })}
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
                      {kind === 'signal' && <span> Deliveries queued: {detail.queued}</span>}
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
