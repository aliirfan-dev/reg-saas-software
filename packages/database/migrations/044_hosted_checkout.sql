-- Durable single-term checkout commands. Hosted URLs and card data never enter the ledger.
CREATE TABLE billing_checkouts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 owner_id uuid NOT NULL REFERENCES users(id),
 command_id uuid NOT NULL,
 plan_id uuid NOT NULL,
 revision integer NOT NULL,
 gateway text NOT NULL,
 state text NOT NULL DEFAULT 'creating' CHECK(state IN ('creating','pending','declined','settled','review')),
 external_id text,
 lease uuid,
 next_at timestamptz NOT NULL DEFAULT now(),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 invoice_id uuid,
 UNIQUE(tenant_id, command_id),
 UNIQUE(gateway, external_id),
 FOREIGN KEY (tenant_id,invoice_id) REFERENCES invoices(tenant_id,id),
 FOREIGN KEY (plan_id,revision) REFERENCES plan_terms(plan_id,revision),
 CHECK ((state='settled')=(invoice_id IS NOT NULL)),
 CHECK (state='creating' OR external_id IS NOT NULL)
);
CREATE UNIQUE INDEX billing_open_checkout ON billing_checkouts(tenant_id)
 WHERE state IN ('creating','pending');
CREATE INDEX billing_checkout_due ON billing_checkouts(tenant_id,next_at)
 WHERE state IN ('creating','pending');
ALTER TABLE billing_checkouts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_checkout ON billing_checkouts USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
REVOKE ALL ON billing_checkouts FROM PUBLIC,rag_runtime;
GRANT SELECT,INSERT,UPDATE(state,external_id,lease,next_at,attempts,updated_at,invoice_id)
 ON billing_checkouts TO rag_runtime;
