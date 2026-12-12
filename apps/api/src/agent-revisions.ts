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
const configurationSnapshot = z.strictObject({
  instructions: z.string().max(8000),
  welcomeMessage: z.string().max(500),
  language: z
    .string()
    .regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
    .max(32),
  responseStyle: z.enum(['professional', 'concise', 'friendly', 'technical']),
  chatProviderCredentialId: z.string().uuid().nullable(),
  branding: z.unknown(),
  allowedDomains: z.array(z.string()).max(100),
  workspaceMemoryEnabled: z.boolean(),
  personalMemoryEnabled: z.boolean(),
  autoMemoryCaptureEnabled: z.boolean()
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
    'SELECT id FROM chatbots WHERE tenant_id=app_tenant_id() AND id=$1' +
      (method === 'POST' ? ' AND archived_at IS NULL' : '') +
      lock,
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
      `SELECT r.revision::integer,r.instructions,r.configuration,r.recorded_at,
              CASE WHEN r.configuration IS NULL THEN NULL
                   WHEN r.configuration->>'chatProviderCredentialId' IS NULL THEN 'Workspace default'
                   ELSE COALESCE((SELECT p.provider||' · '||p.model FROM provider_credentials p
                                  WHERE p.tenant_id=r.tenant_id AND p.id=(r.configuration->>'chatProviderCredentialId')::uuid),
                                 'Saved provider unavailable') END AS chat_provider
       FROM agent_revisions r
       WHERE r.tenant_id=app_tenant_id() AND r.chatbot_id=$1 AND ($2::bigint IS NULL OR r.revision<$2)
       ORDER BY r.revision DESC LIMIT 21`,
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
    'SELECT revision::integer,instructions,configuration FROM agent_revisions WHERE chatbot_id=$1 AND tenant_id=app_tenant_id() ORDER BY revision DESC LIMIT 1',
    [id]
  );
  if (current.rows[0]?.revision !== data.expectedRevision)
    return json({ error: 'VERSION_CONFLICT' }, 409);
  let instructions: string;
  let restoredConfiguration: z.infer<typeof configurationSnapshot> | null = null;
  if ('restoreRevision' in data) {
    const previous = await c.query(
      'SELECT instructions,configuration FROM agent_revisions WHERE tenant_id=app_tenant_id() AND chatbot_id=$1 AND revision=$2',
      [id, data.restoreRevision]
    );
    if (!previous.rows[0]) return json({ error: 'VERSION_NOT_FOUND' }, 404);
    instructions = previous.rows[0].instructions;
    if (previous.rows[0].configuration !== null) {
      const parsed = configurationSnapshot.safeParse(previous.rows[0].configuration);
      if (!parsed.success) return json({ error: 'VERSION_UNAVAILABLE' }, 409);
      restoredConfiguration = parsed.data;
      if (restoredConfiguration.chatProviderCredentialId) {
        const provider = await c.query(
          "SELECT id FROM provider_credentials WHERE tenant_id=app_tenant_id() AND id=$1 AND kind='chat' AND replaced_at IS NULL FOR KEY SHARE",
          [restoredConfiguration.chatProviderCredentialId]
        );
        if (!provider.rows.length) return json({ error: 'CONFIGURATION_UNAVAILABLE' }, 409);
      }
    }
  } else instructions = data.instructions;
  if (!restoredConfiguration && current.rows[0].instructions === instructions)
    return json({ revision: data.expectedRevision, instructions });
  if (restoredConfiguration) {
    await c.query(
      `UPDATE chatbots SET instructions=$2,welcome_message=$3,language=$4,response_style=$5,
         chat_provider_credential_id=$6,branding=$7::jsonb,allowed_domains=$8::jsonb,
         workspace_memory_enabled=$9,personal_memory_enabled=$10,auto_memory_capture_enabled=$11,
         updated_at=now()
       WHERE id=$1 AND tenant_id=app_tenant_id()`,
      [
        id,
        restoredConfiguration.instructions,
        restoredConfiguration.welcomeMessage,
        restoredConfiguration.language,
        restoredConfiguration.responseStyle,
        restoredConfiguration.chatProviderCredentialId,
        JSON.stringify(restoredConfiguration.branding),
        JSON.stringify(restoredConfiguration.allowedDomains),
        restoredConfiguration.workspaceMemoryEnabled,
        restoredConfiguration.personalMemoryEnabled,
        restoredConfiguration.autoMemoryCaptureEnabled
      ]
    );
  } else {
    await c.query(
      'UPDATE chatbots SET instructions=$2,updated_at=now() WHERE id=$1 AND tenant_id=app_tenant_id()',
      [id, instructions]
    );
  }
  const latest = await c.query(
    'SELECT revision::integer,instructions,configuration FROM agent_revisions WHERE chatbot_id=$1 AND tenant_id=app_tenant_id() ORDER BY revision DESC LIMIT 1',
    [id]
  );
  const latestVersion = latest.rows[0];
  if (!latestVersion) return json({ error: 'VERSION_UNAVAILABLE' }, 409);
  const revision = latestVersion.revision as number;
  const changed = revision > data.expectedRevision;
  if (!changed)
    return json({ revision, instructions, configuration: current.rows[0].configuration });
  await c.query(
    "INSERT INTO audit_logs(tenant_id,actor_user_id,action,target_type,target_id,metadata) VALUES(app_tenant_id(),app_user_id(),$1,'chatbot',$2,$3)",
    [
      restoredConfiguration ? 'agent.configuration_restored' : 'agent.instructions_published',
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
  return json({ revision, instructions, configuration: latestVersion.configuration }, 201);
}
