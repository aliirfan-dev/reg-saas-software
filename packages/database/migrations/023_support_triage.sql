ALTER TABLE support_tickets ADD COLUMN priority text NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
  ADD COLUMN department text NOT NULL DEFAULT 'support' CHECK(department IN ('support','engineering','billing','privacy')),
  ADD COLUMN assigned_to uuid REFERENCES users(id),
  ADD COLUMN triage_revision integer NOT NULL DEFAULT 0;
GRANT UPDATE(priority,department,assigned_to,triage_revision) ON support_tickets TO rag_runtime;
CREATE TABLE support_feedback (
  tenant_id uuid NOT NULL, ticket_id uuid NOT NULL, author_id uuid NOT NULL REFERENCES users(id),
  rating integer NOT NULL CHECK(rating BETWEEN 1 AND 5), comment text NOT NULL CHECK(length(comment)<=1000),
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,ticket_id,author_id),
  FOREIGN KEY(tenant_id,ticket_id) REFERENCES support_tickets(tenant_id,id)
);
ALTER TABLE support_feedback ENABLE ROW LEVEL SECURITY;
CREATE POLICY feedback_scope ON support_feedback USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
REVOKE ALL ON support_feedback FROM rag_runtime;
GRANT SELECT,INSERT ON support_feedback TO rag_runtime;
