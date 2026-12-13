ALTER TABLE support_agents DROP CONSTRAINT support_agents_scope_check,
  ADD CONSTRAINT support_agents_scope_check CHECK(scope IN
    ('account:read','knowledge:read','billing:read','tickets:read','health:read','usage:read','payments:read','tickets:escalate'));
ALTER TABLE support_grants DROP CONSTRAINT support_grants_purpose_check,
  ADD CONSTRAINT support_grants_purpose_check CHECK(purpose IN
    ('account:read','billing:read','tickets:read','health:read','usage:read','payments:read','tickets:escalate'));
ALTER TABLE support_grants
 ADD COLUMN ticket_id uuid,
 ADD COLUMN ticket_revision timestamptz,
 ADD FOREIGN KEY (tenant_id,ticket_id) REFERENCES support_tickets(tenant_id,id),
 ADD CHECK (CASE WHEN purpose='tickets:escalate'
 THEN ticket_id IS NOT NULL AND ticket_revision IS NOT NULL
 ELSE ticket_id IS NULL AND ticket_revision IS NULL END);
