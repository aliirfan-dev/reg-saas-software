CREATE TABLE workspace_email_verification (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL REFERENCES users(id),
  email text NOT NULL,
  challenge_id uuid NOT NULL,
  otp_hash text,
  link_hash text,
  expires_at timestamptz NOT NULL,
  delivered boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  verified_at timestamptz,
  PRIMARY KEY(tenant_id,user_id)
);
ALTER TABLE workspace_email_verification ENABLE ROW LEVEL SECURITY;
CREATE POLICY email_verification_scope ON workspace_email_verification
 USING (tenant_id=app_tenant_id() AND user_id=app_user_id())
 WITH CHECK (tenant_id=app_tenant_id() AND user_id=app_user_id());
REVOKE ALL ON workspace_email_verification FROM rag_runtime;
GRANT SELECT,INSERT,UPDATE ON workspace_email_verification TO rag_runtime;
