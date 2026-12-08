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
export async function agentRevisions(
  c: ScopedClient,
  id: string,
  method: string,
  body: unknown,
  before: string | null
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
  if (method === 'GET') {
    const versions = await c.query(
      'SELECT revision::integer,instructions,recorded_at FROM agent_revisions WHERE tenant_id=app_tenant_id() AND chatbot_id=$1 AND ($2::bigint IS NULL OR revision<$2) ORDER BY revision DESC LIMIT 21',
      [id, before]
    );
    return json({
      versions: versions.rows.slice(0, 20),
      next: versions.rows.length > 20 ? versions.rows[19]!.revision : null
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
  return json({ revision, instructions }, 201);
}
