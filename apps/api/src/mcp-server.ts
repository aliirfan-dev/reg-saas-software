import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Database, ScopedClient } from '@rag/database';
import { z } from 'zod';
import { authenticateMcp } from './mcp-auth.js';
import { workspaceSummary } from './workspace-summary.js';
import { workflows } from './workflows.js';
import { publishedArticles } from './product-knowledge.js';
import {
  createMemory,
  deleteMemory,
  listMemories,
  memoryInput,
  updateMemory
} from './persistent-memory.js';
import { RagService } from './rag-service.js';
import { ProviderRegistry, type ProviderResolver } from '@rag/rag';

export async function mcpRequest(
  request: Request,
  db: Database,
  api: string,
  providers: ProviderResolver = new ProviderRegistry()
) {
  const auth = await authenticateMcp(request, db, api);
  const server = new McpServer(
    { name: 'RAG Business Platform', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } }
  );
  const allowed = (permission: string) => !!auth?.scopes.includes(permission);
  const rag = new RagService(db, providers);
  const authRequired = (permission: string, error: 'invalid_token' | 'insufficient_scope') => ({
    content: [
      { type: 'text' as const, text: 'Workspace authorization is required for this action.' }
    ],
    isError: true,
    _meta: {
      'mcp/www_authenticate': [
        `Bearer resource_metadata="${api}/.well-known/oauth-protected-resource/mcp", error="${error}", error_description="The connection requires the ${permission} permission."`
      ]
    }
  });
  const guarded = async (permission: string, fn: (c: ScopedClient) => Promise<unknown>) => {
    if (!auth) return authRequired(permission, 'invalid_token');
    if (!allowed(permission)) return authRequired(permission, 'insufficient_scope');
    const result = await db.withTenantScope(auth.scope, fn);
    await db.withTenantScope(auth.scope, (c) =>
      c.query(
        'UPDATE mcp_connections SET last_tool=now() WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND id=$1',
        [auth.id]
      )
    );
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(result) }],
      structuredContent: { result }
    };
  };
  const actorIn = async (c: ScopedClient) => {
    const current = await c.query<{ role: string }>(
      "SELECT m.role FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=app_tenant_id() AND m.user_id=app_user_id() AND m.status='active' AND u.status='active' LIMIT 1"
    );
    return current.rows[0]
      ? { userId: auth!.scope.userId, canManageWorkspace: current.rows[0].role === 'client_owner' }
      : null;
  };
  server.registerTool(
    'workspace_overview',
    {
      description: 'Read the authorized workspace status, plan and actual product counts.',
      inputSchema: {},
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['workspace:read'] }] }
    },
    () => guarded('workspace:read', async (c) => workspaceSummary(c))
  );
  server.registerTool(
    'agent_catalogue',
    {
      description: 'List assistants in the authorized workspace.',
      inputSchema: {},
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['agents:read'] }] }
    },
    () =>
      guarded(
        'agents:read',
        async (c) =>
          (
            await c.query(
              'SELECT id,name,is_active,language FROM chatbots WHERE tenant_id=app_tenant_id() ORDER BY name LIMIT 100'
            )
          ).rows
      )
  );
  server.registerTool(
    'knowledge_search',
    {
      description:
        'Search published workspace product knowledge. This does not expose tenant documents.',
      inputSchema: { query: z.string().min(2).max(120) },
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['knowledge:read'] }] }
    },
    ({ query }) =>
      guarded('knowledge:read', async (c) =>
        publishedArticles(c, new URLSearchParams({ q: query, page: '1' }))
      )
  );
  server.registerTool(
    'memory_list',
    {
      description:
        'List only the consenting owner’s personal memories and authorized workspace memories.',
      inputSchema: {
        query: z.string().max(160).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).max(100000).optional()
      },
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['memory:read'] }] }
    },
    ({ query, limit, offset }) =>
      guarded('memory:read', async (c) => {
        const actor = await actorIn(c);
        if (!actor) return { error: 'NOT_AUTHORIZED' };
        return listMemories(c, actor, {
          ...(query === undefined ? {} : { query }),
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset })
        });
      })
  );
  const memoryFields = {
    scope: z.enum(['workspace', 'user']),
    chatbotId: z.uuid().nullable().optional(),
    title: z.string().trim().min(1).max(160),
    content: z.string().trim().min(1).max(4000),
    expiresAt: z.string().datetime({ offset: true }),
    consent: z.literal(true)
  };
  server.registerTool(
    'memory_create',
    {
      description:
        'Create a consented, expiring memory. Workspace writes require current owner membership.',
      inputSchema: memoryFields,
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['memory:write'] }] }
    },
    async (input) => {
      if (!auth) return authRequired('memory:write', 'invalid_token');
      if (!allowed('memory:write')) return authRequired('memory:write', 'insufficient_scope');
      const parsed = memoryInput.safeParse(input);
      if (!parsed.success)
        return { content: [{ type: 'text' as const, text: 'INVALID_MEMORY' }], isError: true };
      const actor = await db.withTenantScope(auth.scope, actorIn);
      if (!actor)
        return { content: [{ type: 'text' as const, text: 'NOT_AUTHORIZED' }], isError: true };
      if (parsed.data.scope === 'workspace' && !actor.canManageWorkspace)
        return { content: [{ type: 'text' as const, text: 'NOT_AUTHORIZED' }], isError: true };
      const embedding = await rag.embedMemory(
        auth.scope,
        parsed.data.chatbotId ?? null,
        parsed.data.title,
        parsed.data.content
      );
      return guarded('memory:write', async (c) => {
        const currentActor = await actorIn(c);
        if (!currentActor) return { error: 'NOT_AUTHORIZED' };
        const result = await createMemory(c, currentActor, input, embedding);
        return 'error' in result ? result : result.memory;
      });
    }
  );
  server.registerTool(
    'memory_update',
    {
      description:
        'Update a memory you own or a workspace memory as its current owner. Reconfirm consent and expiry.',
      inputSchema: { id: z.uuid(), ...memoryFields },
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['memory:write'] }] }
    },
    async ({ id, ...input }) => {
      if (!auth) return authRequired('memory:write', 'invalid_token');
      if (!allowed('memory:write')) return authRequired('memory:write', 'insufficient_scope');
      const parsed = memoryInput.safeParse(input);
      if (!parsed.success)
        return { content: [{ type: 'text' as const, text: 'INVALID_MEMORY' }], isError: true };
      const actor = await db.withTenantScope(auth.scope, actorIn);
      if (!actor)
        return { content: [{ type: 'text' as const, text: 'NOT_AUTHORIZED' }], isError: true };
      if (parsed.data.scope === 'workspace' && !actor.canManageWorkspace)
        return { content: [{ type: 'text' as const, text: 'NOT_AUTHORIZED' }], isError: true };
      const existing = await db.withTenantScope(auth.scope, (c) =>
        c.query<{ memory_scope: string }>(
          'SELECT memory_scope FROM agent_memories WHERE tenant_id=app_tenant_id() AND id=$1',
          [id]
        )
      );
      if (
        !existing.rows[0] ||
        (existing.rows[0].memory_scope === 'workspace' && !actor.canManageWorkspace)
      )
        return { content: [{ type: 'text' as const, text: 'NOT_FOUND' }], isError: true };
      const embedding = await rag.embedMemory(
        auth.scope,
        parsed.data.chatbotId ?? null,
        parsed.data.title,
        parsed.data.content
      );
      return guarded('memory:write', async (c) => {
        const currentActor = await actorIn(c);
        if (!currentActor) return { error: 'NOT_AUTHORIZED' };
        const result = await updateMemory(c, currentActor, id, input, embedding);
        return 'error' in result ? result : result.memory;
      });
    }
  );
  server.registerTool(
    'memory_delete',
    {
      description:
        'Permanently delete a personal memory you own or workspace memory as its current owner.',
      inputSchema: { id: z.uuid() },
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['memory:write'] }] }
    },
    ({ id }) =>
      guarded('memory:write', async (c) => {
        const actor = await actorIn(c);
        if (!actor) return { error: 'NOT_AUTHORIZED' };
        return (await deleteMemory(c, actor, id)) ? { deleted: true } : { error: 'NOT_FOUND' };
      })
  );
  server.registerTool(
    'workflow_catalogue',
    {
      description: 'Read workflow definitions and recent execution status.',
      inputSchema: {},
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['workflows:read'] }] }
    },
    () =>
      guarded(
        'workflows:read',
        async (c) =>
          (
            await c.query(
              'SELECT id,name,revision,state,trigger_kind FROM agent_workflows WHERE tenant_id=app_tenant_id() ORDER BY name LIMIT 100'
            )
          ).rows
      )
  );
  server.registerTool(
    'create_workflow_draft',
    {
      description:
        'Create a paused, versioned workflow draft. Review and activate it in the owner dashboard.',
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['workflows:draft'] }] },
      inputSchema: {
        name: z.string().min(1).max(100),
        trigger: z.enum(['manual', 'interval', 'support.opened']),
        minutes: z.number().int().min(15).max(43200).optional(),
        steps: z.array(z.unknown()).min(1).max(12)
      }
    },
    async (v) => {
      if (!auth) return authRequired('workflows:draft', 'invalid_token');
      if (!allowed('workflows:draft')) return authRequired('workflows:draft', 'insufficient_scope');
      return workflows(db, auth.scope, 'save', { ...v, expected: 0 }).then(async (r) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(await r.json()) }]
      }));
    }
  );
  server.registerResource(
    'workspace-overview',
    'rag://workspace/overview',
    { description: 'Current authorized workspace overview', mimeType: 'application/json' },
    async () => {
      if (!auth || !allowed('workspace:read')) throw new Error('NOT_AUTHORIZED');
      return {
        contents: [
          {
            uri: 'rag://workspace/overview',
            mimeType: 'application/json',
            text: JSON.stringify(await db.withTenantScope(auth.scope, (c) => workspaceSummary(c)))
          }
        ]
      };
    }
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await transport.close();
    await server.close();
  }
}
