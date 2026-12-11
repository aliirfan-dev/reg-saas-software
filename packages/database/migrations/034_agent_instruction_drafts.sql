CREATE TABLE agent_instruction_drafts (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  chatbot_id uuid NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision bigint NOT NULL CHECK (revision > 0),
  instructions text NOT NULL CHECK (length(instructions) <= 8000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, chatbot_id, owner_user_id),
  FOREIGN KEY (tenant_id, chatbot_id) REFERENCES chatbots(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE agent_instruction_drafts ENABLE ROW LEVEL SECURITY;
CREATE POLICY agent_instruction_draft_scope ON agent_instruction_drafts
  USING (tenant_id = app_tenant_id() AND owner_user_id = app_user_id())
  WITH CHECK (tenant_id = app_tenant_id() AND owner_user_id = app_user_id());
REVOKE ALL ON agent_instruction_drafts FROM PUBLIC, rag_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_instruction_drafts TO rag_runtime;
