import type { ScopedClient } from '@rag/database';
import { z } from 'zod';

const publish = z.union([
  z.strictObject({
    expectedRevision: z.number().int().positive(),
    instructions: z.string().trim().max(8000)
  }),
  z.strictObject({
    expectedRevision: z.number().int().positive(),
    restoreRevision: z.number().int().positive()
  })
]);
const draft = z.strictObject({
  expectedRevision: z.number().int().nonnegative(),
  instructions: z.string().max(8000)
});
export async function agentRevisions(
  c: ScopedClient,
  id: string,
  method: string,
  body: unknown,
  before: string | null,
  section: 'published' | 'draft' = 'published'
) {
  const json = (data: unknown, status = 200) =>
    Response.json(data, { status, headers: { 'cache-control': 'private, no-store' } });
  if (before !== null && !/^[1-9]\d{0,14}$/.test(before))
    return json({ error: 'INVALID_CURSOR' }, 400);
  const lock = method === 'POST' ? ' FOR UPDATE' : '';
  const bot = await c.query(
    'SELECT id FROM chatbots WHERE tenant_id=app_tenant_id() AND id=$1' + lock,
    [id]
  );
  if (!bot.rows.length) return json({ error: 'NOT_FOUND' }, 404);
  if (section === 'draft') {
    if (method === 'GET') {
      const saved = await c.query(
        'SELECT revision::integer,instructions,updated_at FROM agent_instruction_drafts WHERE tenant_id=app_tenant_id() AND chatbot_id=$1 AND owner_user_id=app_user_id()',
        [id]
      );
      return json(saved.rows[0] ?? null);
    }
    const input = draft.safeParse(body);
    if (!input.success) return json({ error: 'INVALID_INPUT' }, 400);
    const saved =
      input.data.expectedRevision === 0
        ? await c.query(
            `INSERT INTO agent_instruction_drafts(tenant_id,chatbot_id,owner_user_id,revision,instructions)
             VALUES(app_tenant_id(),$1,app_user_id(),1,$2)
             ON CONFLICT(tenant_id,chatbot_id,owner_user_id) DO NOTHING
             RETURNING revision::integer,instructions,updated_at`,
            [id, input.data.instructions]
          )
        : await c.query(
            `UPDATE agent_instruction_drafts SET revision=revision+1,instructions=$2,updated_at=now()
             WHERE tenant_id=app_tenant_id() AND chatbot_id=$1 AND owner_user_id=app_user_id() AND revision=$3
             RETURNING revision::integer,instructions,updated_at`,
            [id, input.data.instructions, input.data.expectedRevision]
          );
    return saved.rows[0] ? json(saved.rows[0], 201) : json({ error: 'VERSION_CONFLICT' }, 409);
  }
  if (method === 'GET') {
    const versions = await c.query(
      'SELECT revision::integer,instructions,recorded_at FROM agent_revisions WHERE tenant_id=app_tenant_id() AND chatbot_id=$1 AND ($2::bigint IS NULL OR revision<$2) ORDER BY revision DESC LIMIT 21',
      [id, before]
    );
    const draft = await c.query(
      'SELECT revision::integer,instructions,updated_at FROM agent_instruction_drafts WHERE tenant_id=app_tenant_id() AND chatbot_id=$1 AND owner_user_id=app_user_id()',
      [id]
    );
    return json({
      versions: versions.rows.slice(0, 20),
      next: versions.rows.length > 20 ? versions.rows[19]!.revision : null,
      draft: draft.rows[0] ?? null
    });
  }
  const input = publish.safeParse(body);
  if (!input.success) return json({ error: 'INVALID_INPUT' }, 400);
  const data = input.data;
  const current = await c.query(
    'SELECT revision::integer,instructions FROM agent_revisions WHERE chatbot_id=$1 AND tenant_id=app_tenant_id() ORDER BY revision DESC LIMIT 1',
    [id]
  );
  if (current.rows[0]?.revision !== data.expectedRevision)
    return json({ error: 'VERSION_CONFLICT' }, 409);
  let instructions: string;
  if ('restoreRevision' in data) {
    const previous = await c.query(
      'SELECT instructions FROM agent_revisions WHERE tenant_id=app_tenant_id() AND chatbot_id=$1 AND revision=$2',
      [id, data.restoreRevision]
    );
    if (!previous.rows[0]) return json({ error: 'VERSION_NOT_FOUND' }, 404);
    instructions = previous.rows[0].instructions;
  } else instructions = data.instructions;
  if (current.rows[0].instructions === instructions)
    return json({ revision: data.expectedRevision, instructions });
  await c.query(
    'UPDATE chatbots SET instructions=$2,updated_at=now() WHERE id=$1 AND tenant_id=app_tenant_id()',
    [id, instructions]
  );
  const revision = data.expectedRevision + 1;
  await c.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id,metadata) VALUES(app_tenant_id(),app_user_id(),'agent.instructions_published','chatbot',$1,$2)",
    [
      id,
      JSON.stringify({
        revision,
        restoredFrom: 'restoreRevision' in data ? data.restoreRevision : null
      })
    ]
  );
  await c.query(
    'DELETE FROM agent_instruction_drafts WHERE tenant_id=app_tenant_id() AND chatbot_id=$1 AND owner_user_id=app_user_id()',
    [id]
  );
  return json({ revision, instructions }, 201);
}
