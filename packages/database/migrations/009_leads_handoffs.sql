CREATE TYPE lead_status AS ENUM ('new', 'contacted', 'qualified', 'closed');
CREATE TYPE handoff_status AS ENUM ('open', 'assigned', 'resolved', 'closed');

CREATE TABLE leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  chatbot_id uuid REFERENCES chatbots(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  email text,
  name text,
  consented_at timestamptz NOT NULL,
  status lead_status NOT NULL DEFAULT 'new',
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (email IS NOT NULL OR name IS NOT NULL)
);
CREATE INDEX leads_tenant_created_idx ON leads(tenant_id, created_at DESC);

CREATE TABLE handoff_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  assigned_to uuid REFERENCES users(id) ON DELETE SET NULL,
  status handoff_status NOT NULL DEFAULT 'open',
  internal_notes text NOT NULL DEFAULT '',
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id)
);
CREATE INDEX handoff_requests_tenant_created_idx ON handoff_requests(tenant_id, created_at DESC);

ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON leads USING (tenant_id=app_tenant_id()) WITH CHECK (tenant_id=app_tenant_id());
ALTER TABLE handoff_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON handoff_requests USING (tenant_id=app_tenant_id()) WITH CHECK (tenant_id=app_tenant_id());
GRANT SELECT,INSERT,UPDATE,DELETE ON leads,handoff_requests TO rag_runtime;
