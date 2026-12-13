-- Existing agents retain their original lifetime until rotated or revoked.
ALTER TABLE support_agents ADD COLUMN expires_at timestamptz,
  ADD COLUMN replaces_id uuid,
  ADD CONSTRAINT support_agent_predecessor FOREIGN KEY(tenant_id,replaces_id)
    REFERENCES support_agents(tenant_id,id),
  ADD CONSTRAINT support_agent_single_successor UNIQUE(tenant_id,replaces_id),
  ADD CONSTRAINT support_agent_expiry CHECK(expires_at IS NULL OR expires_at > created_at);
ALTER TABLE support_agents ALTER COLUMN expires_at SET DEFAULT (now()+interval '1 hour');
CREATE INDEX support_agent_directory ON support_agents(tenant_id,created_at DESC,id DESC);
