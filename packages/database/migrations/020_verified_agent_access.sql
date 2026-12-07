CREATE TABLE support_agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
  token_hash text NOT NULL UNIQUE,
  scope text NOT NULL CHECK(scope='account:read'),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE(tenant_id,id)
);
CREATE TABLE support_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  granted_by uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE,
  purpose text NOT NULL CHECK(purpose='account:read'),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '5 minutes',
  consumed_at timestamptz,
  revoked_at timestamptz,
  FOREIGN KEY(tenant_id,agent_id) REFERENCES support_agents(tenant_id,id)
);
CREATE INDEX support_grants_agent ON support_grants(tenant_id,agent_id);
ALTER TABLE support_agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY support_agent_scope ON support_agents USING (tenant_id=app_tenant_id()) WITH CHECK (tenant_id=app_tenant_id());
CREATE POLICY support_grant_scope ON support_grants USING (tenant_id=app_tenant_id()) WITH CHECK (tenant_id=app_tenant_id());
REVOKE ALL ON support_agents,support_grants FROM rag_runtime;
GRANT SELECT,INSERT ON support_agents,support_grants TO rag_runtime;
GRANT UPDATE(revoked_at) ON support_agents TO rag_runtime;
GRANT UPDATE(revoked_at,consumed_at) ON support_grants TO rag_runtime;
