-- Existing credentials and grants retain their single original scope.
ALTER TABLE support_agents DROP CONSTRAINT support_agents_scope_check,
  ADD CONSTRAINT support_agents_scope_check CHECK(scope IN
    ('account:read','knowledge:read','billing:read','tickets:read','health:read'));
ALTER TABLE support_grants DROP CONSTRAINT support_grants_purpose_check,
  ADD CONSTRAINT support_grants_purpose_check CHECK(purpose IN
    ('account:read','billing:read','tickets:read','health:read'));
CREATE INDEX support_pending_grants ON support_grants(tenant_id,granted_by,expires_at)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
