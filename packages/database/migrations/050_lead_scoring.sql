ALTER TABLE leads ADD COLUMN criteria text[] NOT NULL DEFAULT '{}'
 CHECK(criteria <@ ARRAY['need','budget','authority','timing']::text[] AND cardinality(criteria)<=4);
CREATE TABLE lead_scoring (
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 revision integer NOT NULL CHECK(revision>0),
 need integer NOT NULL CHECK(need BETWEEN 0 AND 100),
 budget integer NOT NULL CHECK(budget BETWEEN 0 AND 100),
 authority integer NOT NULL CHECK(authority BETWEEN 0 AND 100),
 timing integer NOT NULL CHECK(timing BETWEEN 0 AND 100),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(need+budget+authority+timing=100),
 PRIMARY KEY(tenant_id,revision)
);
ALTER TABLE lead_scoring ENABLE ROW LEVEL SECURITY;
CREATE POLICY scoring_read ON lead_scoring FOR SELECT USING(tenant_id=app_tenant_id());
CREATE POLICY scoring_insert ON lead_scoring FOR INSERT WITH CHECK(tenant_id=app_tenant_id() AND EXISTS(
 SELECT 1 FROM tenant_memberships WHERE tenant_id=app_tenant_id() AND user_id=app_user_id() AND status='active' AND role='client_owner'));
REVOKE ALL ON lead_scoring FROM PUBLIC,rag_runtime;
GRANT SELECT,INSERT ON lead_scoring TO rag_runtime;
