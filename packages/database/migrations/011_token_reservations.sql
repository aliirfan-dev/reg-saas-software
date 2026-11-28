CREATE TABLE token_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  reserved_tokens bigint NOT NULL CHECK (reserved_tokens >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX token_reservations_period_idx ON token_reservations(tenant_id, created_at);
ALTER TABLE token_reservations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON token_reservations
  USING (tenant_id=app_tenant_id()) WITH CHECK (tenant_id=app_tenant_id());
GRANT SELECT, INSERT, DELETE ON token_reservations TO rag_runtime;
