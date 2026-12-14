-- Only one short-lived installation challenge per assistant. No page path or raw challenge.
CREATE TABLE widget_checks (
 tenant_id uuid NOT NULL, chatbot_id uuid NOT NULL, owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 public_id uuid NOT NULL, origin text NOT NULL, digest text NOT NULL, expires_at timestamptz NOT NULL, observed_at timestamptz,
 PRIMARY KEY(tenant_id,chatbot_id),
 FOREIGN KEY(tenant_id,chatbot_id) REFERENCES chatbots(tenant_id,id) ON DELETE CASCADE
);
ALTER TABLE widget_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE widget_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY widget_check_scope ON widget_checks USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
REVOKE ALL ON widget_checks FROM PUBLIC,rag_runtime;
GRANT SELECT,INSERT,UPDATE ON widget_checks TO rag_runtime;
