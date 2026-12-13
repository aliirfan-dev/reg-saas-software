-- Bind challenges to one owner, authenticated session and saved contact revision.
ALTER TABLE workspace_email_verification ADD COLUMN session_digest text;
CREATE TABLE workspace_phone_verification (
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 user_id uuid NOT NULL REFERENCES users(id),
 challenge_id uuid NOT NULL UNIQUE,
 profile_revision integer NOT NULL,
 session_digest text NOT NULL,
 code_hash text,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 delivered boolean NOT NULL DEFAULT false,
 expires_at timestamptz NOT NULL,
 verified_at timestamptz,
 PRIMARY KEY (tenant_id,user_id),
 CHECK (verified_at IS NULL OR (delivered AND code_hash IS NULL))
);
ALTER TABLE workspace_phone_verification ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_phone ON workspace_phone_verification
 USING (tenant_id=app_tenant_id() AND user_id=app_user_id())
 WITH CHECK (tenant_id=app_tenant_id() AND user_id=app_user_id());
REVOKE ALL ON workspace_phone_verification FROM PUBLIC,rag_runtime;
GRANT SELECT,INSERT,UPDATE ON workspace_phone_verification TO rag_runtime;
