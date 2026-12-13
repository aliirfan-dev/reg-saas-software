ALTER TABLE support_agents DROP CONSTRAINT support_agents_scope_check,
  ADD CONSTRAINT support_agents_scope_check CHECK(scope IN
    ('account:read','knowledge:read','billing:read','tickets:read','health:read','usage:read','payments:read'));
ALTER TABLE support_grants DROP CONSTRAINT support_grants_purpose_check,
  ADD CONSTRAINT support_grants_purpose_check CHECK(purpose IN
    ('account:read','billing:read','tickets:read','health:read','usage:read','payments:read'));
CREATE INDEX payments_timeline ON payment_records(tenant_id,created_at DESC,id DESC);
