CREATE TABLE support_case_guides (
 tenant_id uuid NOT NULL,
 ticket_id uuid NOT NULL,
 slug text NOT NULL,
 revision integer NOT NULL,
 linked_by uuid NOT NULL REFERENCES users(id),
 linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,ticket_id,slug,revision),
 FOREIGN KEY(tenant_id,ticket_id) REFERENCES support_tickets(tenant_id,id),
 FOREIGN KEY(slug,revision) REFERENCES product_articles(slug,revision)
);
ALTER TABLE support_case_guides ENABLE ROW LEVEL SECURITY;
CREATE POLICY case_guide_scope ON support_case_guides USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
REVOKE ALL ON support_case_guides FROM PUBLIC,rag_runtime;
GRANT SELECT,INSERT ON support_case_guides TO rag_runtime;
CREATE INDEX support_case_activity ON audit_logs(tenant_id,target_id,created_at DESC,id DESC) WHERE target_type='support_ticket';
