CREATE TABLE mcp_connections (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id), user_id uuid NOT NULL REFERENCES users(id),
 client_id text NOT NULL, redirect_uri text NOT NULL, resource text NOT NULL,
 scopes text[] NOT NULL CHECK(cardinality(scopes)>0),
 challenge text NOT NULL, code_hash text UNIQUE, code_until timestamptz NOT NULL DEFAULT now()+interval '2 minutes',
 access_hash text UNIQUE, access_until timestamptz, refresh_hash text UNIQUE,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '30 days',
 created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz, last_seen timestamptz, last_tool timestamptz,
 UNIQUE(tenant_id,user_id,id)
);
CREATE INDEX mcp_owner ON mcp_connections(tenant_id,user_id,created_at DESC);
CREATE TABLE mcp_rotations (
 tenant_id uuid NOT NULL,user_id uuid NOT NULL,connection_id uuid NOT NULL,
 consumed_hash text PRIMARY KEY, consumed_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(tenant_id,user_id,connection_id) REFERENCES mcp_connections(tenant_id,user_id,id) ON DELETE CASCADE
);
CREATE TABLE mcp_drafts (
 tenant_id uuid NOT NULL REFERENCES tenants(id), user_id uuid NOT NULL REFERENCES users(id),
 request_id uuid NOT NULL, fingerprint text NOT NULL, result jsonb NOT NULL,
 PRIMARY KEY(tenant_id,user_id,request_id)
);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['mcp_connections','mcp_rotations','mcp_drafts'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY mcp_scope ON %I USING(tenant_id=app_tenant_id() AND user_id=app_user_id()) WITH CHECK(tenant_id=app_tenant_id() AND user_id=app_user_id())',t);
 EXECUTE format('REVOKE ALL ON %I FROM PUBLIC,rag_runtime',t);
 EXECUTE format('GRANT SELECT,INSERT ON %I TO rag_runtime',t);
 END LOOP;
END $$;
GRANT UPDATE(code_hash,access_hash,access_until,refresh_hash,revoked_at,last_seen,last_tool) ON mcp_connections TO rag_runtime;
