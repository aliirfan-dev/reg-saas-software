import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Database, ScopedClient } from '@rag/database';
import { z } from 'zod';
import { authenticateMcp } from './mcp-auth.js';
import { workspaceSummary } from './workspace-summary.js';
import { workflows } from './workflows.js';
import { publishedArticles } from './product-knowledge.js';

export async function mcpRequest(request: Request, db: Database, api: string) {
  const auth = await authenticateMcp(request, db, api);
  const server = new McpServer(
    { name: 'RAG Business Platform', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } }
  );
  const allowed = (permission: string) => !!auth?.scopes.includes(permission);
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
