CREATE TABLE workspace_entries (
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 visit_digest text NOT NULL,
 entered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,visit_digest)
);
ALTER TABLE workspace_entries ENABLE ROW LEVEL SECURITY;
CREATE POLICY entries_tenant ON workspace_entries USING(tenant_id=app_tenant_id())
 WITH CHECK(tenant_id=app_tenant_id() AND EXISTS(
 SELECT 1 FROM tenant_memberships WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND status='active'));
REVOKE ALL ON workspace_entries FROM PUBLIC,rag_runtime;
GRANT INSERT,SELECT ON workspace_entries TO rag_runtime;
CREATE INDEX workspace_entries_time ON workspace_entries(tenant_id,entered_at DESC);
CREATE INDEX workspace_latency_time ON usage_records(tenant_id,created_at) WHERE duration_ms IS NOT NULL AND outcome='succeeded';
