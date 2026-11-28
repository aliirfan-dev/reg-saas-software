CREATE TYPE billing_interval AS ENUM ('monthly', 'yearly');

CREATE TABLE plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  billing_interval billing_interval NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  limits jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE subscriptions
  ADD COLUMN plan_id uuid REFERENCES plans(id) ON DELETE RESTRICT,
  ADD COLUMN billing_interval billing_interval,
  ADD COLUMN starts_at timestamptz,
  ADD COLUMN ends_at timestamptz,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX subscriptions_tenant_id_idx ON subscriptions(tenant_id, created_at DESC);

ALTER TABLE invoices
  ADD COLUMN subscription_id uuid REFERENCES subscriptions(id) ON DELETE SET NULL,
  ADD COLUMN due_at timestamptz,
  ADD COLUMN paid_at timestamptz,
  ADD COLUMN notes text;
CREATE INDEX invoices_tenant_id_idx ON invoices(tenant_id, created_at DESC);

CREATE TABLE payment_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  invoice_id uuid NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  reference text,
  recorded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_records_tenant_id_idx ON payment_records(tenant_id, created_at DESC);
ALTER TABLE payment_records ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payment_records
  USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
