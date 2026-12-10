ALTER TABLE chatbots
  ADD COLUMN workspace_memory_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN personal_memory_enabled boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT chatbots_tenant_id_id_unique UNIQUE (tenant_id,id);

CREATE TABLE agent_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  memory_scope text NOT NULL CHECK(memory_scope IN ('workspace','user')),
  owner_user_id uuid,
  chatbot_id uuid,
  title text NOT NULL CHECK(length(title) BETWEEN 1 AND 160),
  content text NOT NULL CHECK(length(content) BETWEEN 1 AND 4000),
  expires_at timestamptz NOT NULL,
  consented_by uuid NOT NULL,
  consented_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((memory_scope='workspace' AND owner_user_id IS NULL) OR
         (memory_scope='user' AND owner_user_id IS NOT NULL)),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '365 days'),
  UNIQUE (tenant_id,id),
  FOREIGN KEY (tenant_id,owner_user_id) REFERENCES tenant_memberships(tenant_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,chatbot_id) REFERENCES chatbots(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,consented_by) REFERENCES tenant_memberships(tenant_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,created_by) REFERENCES tenant_memberships(tenant_id,user_id) ON DELETE CASCADE
);

CREATE INDEX agent_memories_active_scope
  ON agent_memories(tenant_id,memory_scope,owner_user_id,expires_at);
CREATE INDEX agent_memories_search
  ON agent_memories USING gin(to_tsvector('simple',title || ' ' || content));

ALTER TABLE agent_memories ENABLE ROW LEVEL SECURITY;
CREATE POLICY agent_memory_scope ON agent_memories
  USING (tenant_id=app_tenant_id() AND
    (memory_scope='workspace' OR owner_user_id=app_user_id()))
  WITH CHECK (tenant_id=app_tenant_id() AND
    ((memory_scope='user' AND owner_user_id=app_user_id() AND EXISTS (
       SELECT 1 FROM tenant_memberships m JOIN users u ON u.id=m.user_id
       WHERE m.tenant_id=app_tenant_id() AND m.user_id=app_user_id()
         AND m.status='active' AND u.status='active'
     )) OR
     (memory_scope='workspace' AND EXISTS (
       SELECT 1 FROM tenant_memberships m JOIN users u ON u.id=m.user_id
       WHERE m.tenant_id=app_tenant_id() AND m.user_id=app_user_id()
         AND m.role='client_owner' AND m.status='active' AND u.status='active'
     ))));
REVOKE ALL ON agent_memories FROM PUBLIC,rag_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON agent_memories TO rag_runtime;
GRANT UPDATE(workspace_memory_enabled,personal_memory_enabled) ON chatbots TO rag_runtime;
