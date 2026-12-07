CREATE TABLE support_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  opened_by uuid NOT NULL REFERENCES users(id),
  request_id uuid NOT NULL,
  subject text NOT NULL CHECK(length(subject) BETWEEN 1 AND 160),
  description text NOT NULL CHECK(length(description) BETWEEN 1 AND 4000),
  category text NOT NULL CHECK(category IN ('technical','billing','privacy','other')),
  status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','waiting_for_customer','escalated','resolved','closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,opened_by,request_id),
  UNIQUE(tenant_id,id)
);
CREATE INDEX support_tickets_directory ON support_tickets(tenant_id,created_at DESC,id DESC);
CREATE TABLE support_updates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id),
  actor_kind text NOT NULL CHECK(actor_kind IN ('customer','staff')),
  request_id uuid NOT NULL,
  message text NOT NULL CHECK(length(message) BETWEEN 1 AND 4000),
  status text NOT NULL CHECK(status IN ('open','in_progress','waiting_for_customer','escalated','resolved','closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,ticket_id,actor_id,request_id),
  FOREIGN KEY(tenant_id,ticket_id) REFERENCES support_tickets(tenant_id,id)
);
CREATE INDEX support_updates_history ON support_updates(tenant_id,ticket_id,id);
ALTER TABLE support_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_updates ENABLE ROW LEVEL SECURITY;
CREATE POLICY support_ticket_scope ON support_tickets USING (tenant_id=app_tenant_id()) WITH CHECK (tenant_id=app_tenant_id());
CREATE POLICY support_update_scope ON support_updates USING (tenant_id=app_tenant_id()) WITH CHECK (tenant_id=app_tenant_id());
REVOKE ALL ON support_tickets,support_updates FROM rag_runtime;
GRANT SELECT,INSERT ON support_tickets,support_updates TO rag_runtime;
GRANT UPDATE(status,updated_at) ON support_tickets TO rag_runtime;
