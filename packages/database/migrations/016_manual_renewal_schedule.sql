ALTER TABLE subscriptions
  ADD COLUMN renew_manually_billed boolean NOT NULL DEFAULT false,
  ADD COLUMN renewal_grace_days integer NOT NULL DEFAULT 0 CHECK(renewal_grace_days BETWEEN 0 AND 366),
  ADD COLUMN renewal_anchor_day integer CHECK(renewal_anchor_day BETWEEN 1 AND 31);
CREATE TABLE billing_notices (
 tenant_id uuid NOT NULL REFERENCES tenants(id),kind text NOT NULL CHECK(kind IN ('renewal_due','invoice_overdue')),
 target_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,kind,target_id)
);
ALTER TABLE billing_notices ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_notices ON billing_notices USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
CREATE INDEX billing_due_terms ON subscriptions(tenant_id,ends_at) WHERE renew_manually_billed AND NOT cancel_at_end;
CREATE INDEX billing_due_invoices ON invoices(tenant_id,due_at) WHERE status='open';
