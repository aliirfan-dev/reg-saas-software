ALTER TABLE support_agents DROP CONSTRAINT support_agents_scope_check,
  ADD CONSTRAINT support_agents_scope_check CHECK(scope IN
    ('account:read','knowledge:read','billing:read','tickets:read','health:read','usage:read','payments:read','tickets:escalate','crm:read'));
ALTER TABLE support_grants DROP CONSTRAINT support_grants_purpose_check,
  ADD CONSTRAINT support_grants_purpose_check CHECK(purpose IN
    ('account:read','billing:read','tickets:read','health:read','usage:read','payments:read','tickets:escalate','crm:read'));
