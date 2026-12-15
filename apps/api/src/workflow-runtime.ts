import type { Database, ScopedClient } from '@rag/database';
import { capacity, type Step } from './workflows.js';
import { evaluateRetrieval } from './agent-evaluation.js';
import { RagServiceError, type RagResponse, type RagService } from './rag-service.js';

type Task = {
  id: string;
  actor_id: string;
  step: number;
  attempt: number;
  approved_step: number | null;
  approved_revision: string | null;
  input: string;
  result: RagResponse | null;
  steps: Step[];
};
function logStep(c: ScopedClient, r: Task, kind: string, detail: unknown) {
  return c.query(
    'INSERT INTO agent_run_steps(tenant_id,run_id,step,kind,detail) VALUES(app_tenant_id(),$1,$2,$3,$4)',
    [r.id, r.step, kind, JSON.stringify(detail)]
  );
}
// Complete all database-only transitions inside their claiming transaction. A provider call
// has a separate lease. An ambiguous interruption is never automatically charged again.
export async function tickTenant(db: Database, tenant: string, rag: Pick<RagService, 'answer'>) {
  const scoped = <T>(fn: (c: ScopedClient) => Promise<T>) =>
    db.withTransaction(async (c) => {
      await c.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
      return fn(c);
    });
  const claim = await scoped(async (c) => {
    await c.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('workflow:'||app_tenant_id()::text,0))"
    );
    await c.query(
      "UPDATE agent_runs SET state='failed',error=CASE WHEN state='calling' THEN 'CALL_OUTCOME_UNKNOWN' ELSE 'DEADLINE_EXCEEDED' END WHERE tenant_id=app_tenant_id() AND state IN('queued','calling','approval') AND (deadline<=now() OR (state='calling' AND next_at<=now()))"
    );
    // Claim a bounded batch. Marking the schedule, the audit and all outbox
    // inserts commit together. Editing notes doesn't re-arm a due date.
    await c.query(`WITH due_leads AS (
    SELECT l.id FROM leads l JOIN tenants t ON t.id=l.tenant_id
    WHERE l.tenant_id=app_tenant_id() AND t.status IN ('active','trial')
    AND l.status<>'closed' AND l.follow_up_event IS NULL
    AND l.follow_up <= (now() AT TIME ZONE 'UTC')::date
    ORDER BY l.follow_up,l.id LIMIT 100 FOR UPDATE OF l SKIP LOCKED
    ), marked AS (
    UPDATE leads l SET follow_up_event=gen_random_uuid() FROM due_leads d
    WHERE l.id=d.id AND l.tenant_id=app_tenant_id() RETURNING l.follow_up_event,l.id,l.tenant_id)
    INSERT INTO audit_logs(id,tenant_id,action,target_type,target_id)
    SELECT follow_up_event,tenant_id,'lead.follow_up_due','lead',id FROM marked`);
    const due = await c.query(
      "SELECT id,revision,owner_id,next_at,interval_minutes FROM agent_workflows WHERE tenant_id=app_tenant_id() AND state='active' AND trigger_kind='interval' AND next_at<=now() ORDER BY next_at LIMIT 1 FOR UPDATE"
    );
    const w = due.rows[0];
    if (w) {
      const added = await c.query(
        "INSERT INTO agent_runs(tenant_id,workflow_id,revision,request_key,input,actor_id) SELECT app_tenant_id(),$1,$2,$3,'Scheduled review',$4 WHERE " +
          capacity +
          ' ON CONFLICT DO NOTHING RETURNING id',
        [w.id, w.revision, 'schedule:' + new Date(w.next_at).toISOString(), w.owner_id]
      );
      if (added.rows.length)
        await c.query(
          "UPDATE agent_workflows SET next_at=now()+interval_minutes*interval '1 minute' WHERE tenant_id=app_tenant_id() AND id=$1",
          [w.id]
        );
    }
    const r = (
      await c.query<Task>(
        "SELECT r.id,r.actor_id,r.step,r.attempt,r.input,r.result,r.approved_step,r.approved_revision,v.steps FROM agent_runs r JOIN agent_workflow_versions v ON (v.tenant_id,v.workflow_id,v.revision)=(r.tenant_id,r.workflow_id,r.revision) JOIN agent_workflows w ON w.id=r.workflow_id AND w.tenant_id=r.tenant_id WHERE r.tenant_id=app_tenant_id() AND r.state='queued' AND r.next_at<=now() AND w.state='active' ORDER BY r.next_at,r.id LIMIT 1 FOR UPDATE OF r"
      )
    ).rows[0];
    if (!r) return null;
    const step = r.steps[r.step];
    const authorized = await c.query(
      "SELECT 1 FROM tenant_memberships m JOIN users u ON u.id=m.user_id JOIN tenants t ON t.id=m.tenant_id WHERE m.tenant_id=app_tenant_id() AND m.user_id=$1 AND m.role='client_owner' AND m.status='active' AND u.status='active' AND t.status IN('active','trial')",
      [r.actor_id]
    );
    if (!authorized.rows.length || !step) {
      await c.query(
        "UPDATE agent_runs SET state='failed',error='AUTHORITY_UNAVAILABLE' WHERE id=$1 AND tenant_id=app_tenant_id()",
        [r.id]
      );
      return null;
    }
    if (step.kind === 'agent') {
      const permitted = await c.query(
        `SELECT b.workflow_approval_required,
          (SELECT max(revision) FROM agent_revisions WHERE tenant_id=b.tenant_id AND chatbot_id=b.id) AS revision
          FROM chatbots b WHERE id=$1 AND tenant_id=app_tenant_id() AND is_active AND allow_workflow_rag FOR SHARE`,
        [step.bot]
      );
      if (!permitted.rows.length) {
        await c.query(
          "UPDATE agent_runs SET state='failed',error='AGENT_ACCESS_REVOKED' WHERE tenant_id=app_tenant_id() AND id=$1",
          [r.id]
        );
        return null;
      }
      const policy = permitted.rows[0]!;
      if (
        policy.workflow_approval_required &&
        (r.approved_step !== r.step || r.approved_revision !== policy.revision)
      ) {
        await c.query(
          "UPDATE agent_runs SET state='approval',approval_revision=$2,approved_step=NULL,approved_revision=NULL WHERE id=$1 AND tenant_id=app_tenant_id()",
          [r.id, policy.revision]
        );
        return null;
      }
      await c.query(
        "UPDATE agent_runs SET state='calling',attempt=attempt+1,next_at=now()+interval '5 minutes' WHERE id=$1 AND tenant_id=app_tenant_id()",
        [r.id]
      );
      return {
        r,
        bot: step.bot,
        check: step.check,
        revision: policy.revision as string,
        question:
          step.context === 'previous' && r.result?.status === 'answered'
            ? (r.input + '\nPrior specialist response:\n' + r.result.answer).slice(0, 4000)
            : r.input
      };
    }
    const next =
      step.kind === 'branch' && !r.input.toLowerCase().includes(step.contains.toLowerCase())
        ? step.otherwise
        : r.step + 1;
    if (step.kind === 'signal') {
      // Reuse the signed v1 outbox. The workflow can neither select a URL nor send text.
      const queued = await c.query(
        `INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id)
 VALUES(app_tenant_id(),$1,'run.signal','agent_run',$2) RETURNING id`,
        [r.actor_id, r.id]
      );
      const count = (
        await c.query(
          'SELECT count(*)::int AS total FROM webhook_deliveries WHERE tenant_id=app_tenant_id() AND event_id=$1',
          [queued.rows[0]!.id]
        )
      ).rows[0]!.total;
      await logStep(c, r, step.kind, { queued: count, ...(count ? { next } : {}) });
      if (!count) {
        await c.query(
          "UPDATE agent_runs SET state='failed',error='NO_SIGNAL_SUBSCRIBER' WHERE tenant_id=app_tenant_id() AND id=$1",
          [r.id]
        );
        return null;
      }
    } else await logStep(c, r, step.kind, { next });
    await c.query(
      "UPDATE agent_runs SET state=$2,step=$3,next_at=now()+$4::int*interval '1 second',attempt=0 WHERE id=$1 AND tenant_id=app_tenant_id()",
      [
        r.id,
        step.kind === 'finish' ? 'done' : step.kind === 'approval' ? 'approval' : 'queued',
        step.kind === 'approval' ? r.step : next,
        step.kind === 'delay' ? step.seconds : 0
      ]
    );
    return null;
  });
  if (!claim) return;
  const { r, bot, question } = claim;
  let result: RagResponse;
  try {
    result = await rag.answer({
      tenantId: tenant,
      userId: r.actor_id,
      chatbotId: bot,
      question,
      agentRunId: r.id,
      ...(claim.check ? { retrieval: { includeMemories: false } } : {}),
      agentRevision: claim.revision
    });
  } catch (e) {
    const code = e instanceof RagServiceError ? e.code : 'CALL_OUTCOME_UNKNOWN';
    const retry = code === 'PROVIDER_RATE_LIMITED' && r.attempt < 2;
    await scoped((c) =>
      c.query(
        "UPDATE agent_runs SET state=$2,error=$3,next_at=now()+$4::int*interval '1 second' WHERE tenant_id=app_tenant_id() AND id=$1 AND state='calling' AND step=$5",
        [r.id, retry ? 'queued' : 'failed', code, 30 * 2 ** r.attempt, r.step]
      )
    );
    return;
  }
  const evaluation = claim.check ? evaluateRetrieval(claim.check, result) : undefined;
  await scoped(async (c) => {
    const updated = await c.query(
      `UPDATE agent_runs SET state=CASE WHEN $4 THEN 'failed' ELSE 'queued' END,
       step=CASE WHEN $4 THEN step ELSE step+1 END,next_at=now(),attempt=0,
       error=CASE WHEN $4 THEN 'EVALUATION_MISMATCH' END,result=$2
       WHERE id=$1 AND tenant_id=app_tenant_id() AND state='calling' AND step=$3 AND deadline>now() RETURNING id`,
      [r.id, JSON.stringify(result), r.step, evaluation?.passed === false]
    );
    if (updated.rows.length)
      await logStep(c, r, 'agent', {
        bot,
        revision: claim.revision,
        status: result.status,
        evaluation,
        sources: result.sources.map((s) => s.chunkId)
      });
  });
}
export async function tickWorkflows(db: Database, rag: Pick<RagService, 'answer'>) {
  return forActiveTenants(db, (id) => tickTenant(db, id, rag));
}
export async function forActiveTenants(db: Database, tick: (tenant: string) => Promise<void>) {
  let processed = 0,
    failed = 0;
  let cursor: string | null = null;
  for (;;) {
    const page: { rows: { id: string }[] } = await db.query(
      "SELECT id FROM tenants WHERE ($1::uuid IS NULL OR id>$1) AND status IN('active','trial') ORDER BY id LIMIT 100",
      [cursor]
    );
    if (!page.rows.length) return { processed, failed };
    for (const t of page.rows) {
      // Each tick owns its transaction. A failed tenant must not starve later pages.
      try {
        await tick(t.id);
        processed++;
      } catch {
        failed++;
      }
      cursor = t.id;
    }
  }
}
