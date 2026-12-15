import { createHash } from 'node:crypto';
import { z } from 'zod';
import { checkSchema } from './agent-evaluation.js';
import type { Database, ScopedClient, TenantScope } from '@rag/database';
export const workflowStep = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('agent'),
    bot: z.uuid(),
    context: z.enum(['question', 'previous']),
    check: checkSchema.optional()
  }),
  z.strictObject({
    kind: z.literal('branch'),
    contains: z.string().min(1).max(120),
    otherwise: z.number().int().positive()
  }),
  z.strictObject({ kind: z.literal('approval') }),
  z.strictObject({ kind: z.literal('signal') }),
  z.strictObject({ kind: z.literal('delay'), seconds: z.number().int().min(1).max(3600) }),
  z.strictObject({ kind: z.literal('finish') })
]);
export type Step = z.infer<typeof workflowStep>;
const definition = z
  .strictObject({
    id: z.uuid().optional(),
    expected: z.number().int().nonnegative(),
    name: z.string().trim().min(1).max(100),
    trigger: z.enum(['manual', 'interval', 'support.opened']),
    minutes: z.number().int().min(15).max(43200).optional(),
    steps: z.array(workflowStep).min(1).max(12)
  })
  .superRefine((v, c) => {
    if (
      v.steps.at(-1)?.kind !== 'finish' ||
      v.steps.filter((step) => step.kind === 'signal').length > 1 ||
      v.steps.some(
        (s, i) =>
          s.kind === 'agent' &&
          s.check &&
          (i !== 0 || v.steps.length !== 2 || s.context !== 'question' || v.trigger !== 'manual')
      ) ||
      (v.trigger === 'interval') !== (v.minutes !== undefined) ||
      v.steps.some(
        (s, i) => s.kind === 'branch' && (s.otherwise <= i || s.otherwise >= v.steps.length)
      ) ||
      new Set(v.steps.filter((s) => s.kind === 'agent').map((s) => s.bot)).size !==
        v.steps.filter((s) => s.kind === 'agent').length
    )
      c.addIssue({ code: 'custom', message: 'Invalid execution graph' });
  });
const json = (v: unknown, status = 200) =>
  Response.json(v, { status, headers: { 'cache-control': 'no-store' } });
const bad = (status = 400) =>
  json(
    {
      error: status === 409 ? 'WORKFLOW_CONFLICT' : status === 404 ? 'NOT_FOUND' : 'INVALID_INPUT'
    },
    status
  );
const lock = (c: ScopedClient) =>
  c.query("SELECT pg_advisory_xact_lock(hashtextextended('workflow:'||app_tenant_id()::text,0))");
export const capacity =
  "(SELECT count(*) FROM agent_runs WHERE tenant_id=app_tenant_id() AND state IN('queued','calling','approval'))<32";
async function audit(c: ScopedClient, id: string, event: string) {
  await c.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(app_tenant_id(),app_user_id(),$1,'workflow',$2)",
    [event, id]
  );
}

async function saveWorkflow(c: ScopedClient, body: unknown, requestId?: string) {
  const input = definition.safeParse(body);
  if (!input.success) return bad();
  const v = input.data;

  const fingerprint = requestId
    ? createHash('sha256').update(JSON.stringify(v)).digest('hex')
    : null;
  if (requestId) {
    if (v.id || v.expected !== 0) return bad();
    const prev = (
      await c.query(
        'SELECT fingerprint,result FROM mcp_drafts WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND request_id=$1',
        [requestId]
      )
    ).rows[0];
    if (prev) return prev.fingerprint === fingerprint ? json(prev.result) : bad(409);
  }
  for (const step of v.steps) {
    if (
      step.kind === 'agent' &&
      !(
        await c.query(
          'SELECT id FROM chatbots WHERE tenant_id=app_tenant_id() AND id=$1 AND allow_workflow_rag AND is_active',
          [step.bot]
        )
      ).rows.length
    )
      return bad();
  }
  const params = [v.name, v.trigger, v.minutes ?? null];
  const result = v.id
    ? await c.query(
        "UPDATE agent_workflows SET name=$1,trigger_kind=$2,interval_minutes=$3,state='paused',next_at=NULL,revision=revision+1 WHERE id=$4 AND tenant_id=app_tenant_id() AND revision=$5 AND state<>'archived' RETURNING id,revision",
        [...params, v.id, v.expected]
      )
    : v.expected === 0
      ? await c.query(
          "INSERT INTO agent_workflows(tenant_id,owner_id,name,trigger_kind,interval_minutes,state,revision) SELECT app_tenant_id(),app_user_id(),$1,$2,$3,'paused',1 WHERE (SELECT count(*) FROM agent_workflows WHERE tenant_id=app_tenant_id())<100 RETURNING id,revision",
          params
        )
      : { rows: [] };
  const row = result.rows[0];
  if (!row) return bad(409);
  await c.query(
    'INSERT INTO agent_workflow_versions(tenant_id,workflow_id,revision,steps) VALUES(app_tenant_id(),$1,$2,$3)',
    [row.id, row.revision, JSON.stringify(v.steps)]
  );
  await audit(c, row.id, 'workflow.saved');
  if (requestId)
    await c.query(
      'INSERT INTO mcp_drafts(tenant_id,user_id,request_id,fingerprint,result) VALUES(app_tenant_id(),app_user_id(),$1,$2,$3)',
      [requestId, fingerprint, JSON.stringify(row)]
    );
  return json(row, 201);
}
export async function saveMcpDraft(c: ScopedClient, body: unknown, requestId?: string) {
  await lock(c);
  return saveWorkflow(c, body, requestId);
}
export async function workflows(db: Database, scope: TenantScope, op: string, body: unknown) {
  return db.withTenantScope(scope, async (c) => {
    if (op === 'list') {
      const flows = await c.query(
        'SELECT w.id,w.name,w.revision,w.state,w.trigger_kind,w.interval_minutes,v.steps FROM agent_workflows w JOIN agent_workflow_versions v ON (v.tenant_id,v.workflow_id,v.revision)=(w.tenant_id,w.id,w.revision) WHERE w.tenant_id=app_tenant_id() ORDER BY name LIMIT 100'
      );
      const bots = await c.query(
        'SELECT id,name,is_active,allow_workflow_rag,workflow_approval_required FROM chatbots WHERE tenant_id=app_tenant_id() AND archived_at IS NULL ORDER BY name'
      );
      const runs = await c.query(
        `WITH recent AS (SELECT * FROM agent_runs WHERE tenant_id=app_tenant_id() ORDER BY created_at DESC,id DESC LIMIT 30)
          SELECT r.id,w.name,r.revision,r.state,r.step,r.error,r.result,r.created_at,r.approval_revision,
                CASE WHEN r.state='approval' THEN r.input END AS pending_input,
                v.steps->r.step AS current_step,
                (SELECT jsonb_agg(jsonb_build_object('step',s.step,'kind',s.kind,'detail',s.detail) ORDER BY step)
                   FROM agent_run_steps s WHERE s.tenant_id=r.tenant_id AND s.run_id=r.id) AS history,
                count(u.id)::int AS provider_requests,
                coalesce(sum(u.input_tokens::bigint+u.output_tokens),0)::text AS recorded_tokens,
                coalesce(sum(u.estimated_cost_micros),0)::text AS estimated_cost_micros,
                avg(u.duration_ms)::double precision AS average_latency_ms,
                count(u.duration_ms)::int AS latency_samples,
                count(*) FILTER(WHERE u.outcome='failed')::int AS provider_failures
           FROM recent r
           JOIN agent_workflow_versions v ON (v.tenant_id,v.workflow_id,v.revision)=(r.tenant_id,r.workflow_id,r.revision)
           JOIN agent_workflows w ON w.tenant_id=r.tenant_id AND w.id=r.workflow_id
           LEFT JOIN usage_records u ON u.tenant_id=r.tenant_id AND u.agent_run_id=r.id
          WHERE r.tenant_id=app_tenant_id()
          GROUP BY r.id,w.name,r.revision,r.state,r.step,r.error,r.result,r.created_at,r.approval_revision,r.input,v.steps,r.tenant_id
          ORDER BY r.created_at DESC,r.id DESC`
      );
      return json({ flows: flows.rows, bots: bots.rows, runs: runs.rows });
    }
    await lock(c);
    if (op === 'save') return saveWorkflow(c, body);
    if (op === 'access') {
      const v = z
        .strictObject({ id: z.uuid(), allow: z.boolean(), requireApproval: z.boolean().optional() })
        .safeParse(body);
      if (!v.success) return bad();
      const r = await c.query(
        'UPDATE chatbots SET allow_workflow_rag=$2,workflow_approval_required=COALESCE($3,workflow_approval_required) WHERE tenant_id=app_tenant_id() AND id=$1 AND archived_at IS NULL AND (NOT $2 OR is_active) RETURNING id',
        [v.data.id, v.data.allow, v.data.requireApproval ?? null]
      );
      if (!r.rows.length) return bad(404);
      await audit(c, v.data.id, v.data.allow ? 'workflow.rag_allowed' : 'workflow.rag_revoked');
      if (v.data.requireApproval !== undefined)
        await audit(
          c,
          v.data.id,
          v.data.requireApproval ? 'workflow.approval_required' : 'workflow.approval_removed'
        );
      return json({ ok: true });
    }
    if (op === 'batch') {
      const input = z
        .strictObject({
          requestId: z.uuid(),
          cases: z
            .array(z.strictObject({ id: z.uuid(), revision: z.number().int().positive() }))
            .min(2)
            .max(10)
        })
        .safeParse(body);
      if (
        !input.success ||
        new Set(input.data.cases.map((item) => item.id)).size !== input.data.cases.length
      )
        return bad();
      const { cases, requestId } = input.data;
      const key = 'evaluation:' + requestId.toLowerCase();
      const prior = await c.query(
        'SELECT id,workflow_id,revision FROM agent_runs WHERE tenant_id=app_tenant_id() AND request_key=$1 ORDER BY workflow_id',
        [key]
      );
      if (prior.rows.length) {
        if (
          prior.rows.length !== cases.length ||
          prior.rows.some(
            (r) => !cases.some((item) => item.id === r.workflow_id && item.revision === r.revision)
          )
        )
          return bad(409);
        return json({ runs: prior.rows });
      }
      const selected = await c.query(
        `SELECT w.id,w.revision,v.steps->0->'check'->>'question' AS question
 FROM agent_workflows w JOIN agent_workflow_versions v ON (v.tenant_id,v.workflow_id,v.revision)=(w.tenant_id,w.id,w.revision)
 JOIN chatbots b ON b.tenant_id=w.tenant_id AND b.id::text=lower(v.steps->0->>'bot') AND b.is_active AND b.allow_workflow_rag AND b.archived_at IS NULL
 WHERE w.tenant_id=app_tenant_id() AND w.id=ANY($1::uuid[]) AND w.state='active' AND w.trigger_kind='manual' AND v.steps->0->'check'->>'question' IS NOT NULL
 ORDER BY w.id FOR SHARE OF b`,
        [cases.map((item) => item.id)]
      );
      if (
        selected.rows.length !== cases.length ||
        selected.rows.some(
          (r) => !cases.some((item) => item.id === r.id && item.revision === r.revision)
        )
      )
        return bad(409);
      const used = await c.query(
        "SELECT count(*)::int AS n FROM agent_runs WHERE tenant_id=app_tenant_id() AND state IN ('queued','approval','calling')"
      );
      if (used.rows[0]!.n + cases.length > 32) return bad(409);
      const runs = [];
      for (const row of selected.rows) {
        const run = (
          await c.query(
            'INSERT INTO agent_runs(tenant_id,workflow_id,revision,request_key,input,actor_id) VALUES(app_tenant_id(),$1,$2,$3,$4,app_user_id()) RETURNING id,workflow_id,revision',
            [row.id, row.revision, key, row.question]
          )
        ).rows[0]!;
        await audit(c, run.id, 'workflow.submitted');
        runs.push(run);
      }
      return json({ runs }, 201);
    }

    if (op === 'run') {
      const v = z
        .strictObject({
          id: z.uuid(),
          requestId: z.uuid(),
          expectedRevision: z.number().int().positive().optional(),
          question: z.string().trim().min(1).max(2000)
        })
        .safeParse(body);
      if (!v.success) return bad();
      const prior = (
        await c.query(
          'SELECT id,input,revision FROM agent_runs WHERE tenant_id=app_tenant_id() AND workflow_id=$1 AND request_key=$2',
          [v.data.id, v.data.requestId]
        )
      ).rows[0];
      if (prior)
        return prior.input === v.data.question &&
          (v.data.expectedRevision === undefined || prior.revision === v.data.expectedRevision)
          ? json({ id: prior.id })
          : bad(409);
      const current = (
        await c.query(
          `SELECT w.revision,v.steps->0->'check'->>'question' AS scenario
         FROM agent_workflows w JOIN agent_workflow_versions v ON
         (v.tenant_id,v.workflow_id,v.revision)=(w.tenant_id,w.id,w.revision)
         WHERE w.tenant_id=app_tenant_id() AND w.id=$1 AND w.state='active'`,
          [v.data.id]
        )
      ).rows[0];
      if (
        !current ||
        ((current.scenario !== null || v.data.expectedRevision !== undefined) &&
          current.revision !== v.data.expectedRevision) ||
        (current.scenario !== null && current.scenario !== v.data.question)
      )
        return bad(409);
      const r = await c.query(
        "INSERT INTO agent_runs(tenant_id,workflow_id,revision,request_key,input,actor_id) SELECT tenant_id,id,revision,$2,$3,app_user_id() FROM agent_workflows WHERE tenant_id=app_tenant_id() AND id=$1 AND state='active' AND " +
          capacity +
          ' RETURNING id',
        [v.data.id, v.data.requestId, v.data.question]
      );
      if (!r.rows.length) return bad(409);
      await audit(c, r.rows[0]!.id, 'workflow.submitted');
      return json(r.rows[0], 201);
    }
    const v = z
      .strictObject({
        id: z.uuid(),
        action: z.enum(['active', 'paused', 'archived', 'restore', 'cancel', 'approve']),
        approvalRevision: z
          .string()
          .regex(/^[1-9]\d{0,17}$/)
          .optional(),
        expectedStep: z.number().int().min(0).max(11).optional()
      })
      .safeParse(body);
    if (!v.success) return bad();
    const { id, action } = v.data;
    const result =
      action === 'cancel' || action === 'approve'
        ? await c.query(
            action === 'cancel'
              ? "UPDATE agent_runs SET state='cancelled' WHERE id=$1 AND tenant_id=app_tenant_id() AND state IN('calling','queued','approval') RETURNING id"
              : `UPDATE agent_runs SET state='queued',
                 approved_step=CASE WHEN approval_revision IS NOT NULL THEN step END,
                 approved_revision=approval_revision,approval_revision=NULL,
                 step=CASE WHEN approval_revision IS NULL THEN step+1 ELSE step END,next_at=now()
                 WHERE id=$1 AND tenant_id=app_tenant_id() AND state='approval' AND deadline>now()
                 AND approval_revision IS NOT DISTINCT FROM $2::bigint
                 AND (step=$3 OR ($3 IS NULL AND approval_revision IS NULL)) RETURNING id`,
            action === 'cancel'
              ? [id]
              : [id, v.data.approvalRevision ?? null, v.data.expectedStep ?? null]
          )
        : action === 'restore'
          ? await c.query(
              "UPDATE agent_workflows SET state='paused',next_at=NULL WHERE id=$1 AND tenant_id=app_tenant_id() AND state='archived' RETURNING id",
              [id]
            )
          : await c.query(
              "UPDATE agent_workflows SET state=$2,next_at=CASE WHEN $2='active' AND trigger_kind='interval' THEN now()+interval_minutes*interval '1 minute' END WHERE id=$1 AND tenant_id=app_tenant_id() AND state<>'archived' RETURNING id",
              [id, action]
            );
    if (!result.rows.length) return bad(409);
    if (action === 'archived')
      await c.query(
        "UPDATE agent_runs SET state='cancelled' WHERE tenant_id=app_tenant_id() AND workflow_id=$1 AND state IN('queued','calling','approval')",
        [id]
      );
    await audit(c, id, 'workflow.' + action);
    return json({ id });
  });
}
