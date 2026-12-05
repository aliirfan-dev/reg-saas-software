-- Freeze the known terms at cutover. Earlier agreed prices and currencies cannot be inferred.
LOCK TABLE plans, subscriptions, invoices, payment_records IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM payment_records p JOIN invoices i ON i.id=p.invoice_id WHERE p.tenant_id<>i.tenant_id)
    OR EXISTS (SELECT FROM invoices i JOIN subscriptions s ON s.id=i.subscription_id WHERE i.tenant_id<>s.tenant_id)
    OR EXISTS (SELECT FROM invoices i LEFT JOIN payment_records p ON p.invoice_id=i.id
      GROUP BY i.id HAVING coalesce(sum(p.amount_cents),0)>i.amount_cents
        OR (i.status='paid' AND coalesce(sum(p.amount_cents),0)<>i.amount_cents)
        OR (i.status='open' AND coalesce(sum(p.amount_cents),0)=i.amount_cents)) THEN
    RAISE EXCEPTION 'Contradictory billing history: reconcile ownership or settlement evidence before upgrading';
  END IF;
END $$;

ALTER TABLE plans ADD COLUMN currency text CHECK(currency ~ '^[A-Z]{3}$');
CREATE TABLE plan_terms (
  plan_id uuid NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  revision integer NOT NULL, name text NOT NULL, billing_interval billing_interval NOT NULL,
  amount_cents integer NOT NULL, currency text, limits jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(plan_id,revision)
);
INSERT INTO plan_terms(plan_id,revision,name,billing_interval,amount_cents,currency,limits)
SELECT id,1,name,billing_interval,amount_cents,currency,limits FROM plans;
REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON plan_terms FROM rag_runtime;

CREATE FUNCTION public.version_plan_terms() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' OR (OLD.name,OLD.billing_interval,OLD.amount_cents,OLD.currency,OLD.limits)
     IS DISTINCT FROM (NEW.name,NEW.billing_interval,NEW.amount_cents,NEW.currency,NEW.limits) THEN
    INSERT INTO public.plan_terms(plan_id,revision,name,billing_interval,amount_cents,currency,limits)
    SELECT NEW.id,coalesce(max(revision),0)+1,NEW.name,NEW.billing_interval,NEW.amount_cents,NEW.currency,NEW.limits
    FROM public.plan_terms WHERE plan_id=NEW.id;
    IF TG_OP='UPDATE' AND OLD.currency IS DISTINCT FROM NEW.currency THEN
      INSERT INTO public.audit_logs(actor_user_id,action,target_type,target_id,metadata)
      SELECT (SELECT user_id FROM public.sessions WHERE token_hash=current_setting('app.plan_session_digest',true)),
         'plan.currency_changed','plan',NEW.id,jsonb_build_object('before',OLD.currency,'after',NEW.currency);
    END IF;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.version_plan_terms() FROM PUBLIC;
CREATE TRIGGER version_plan AFTER INSERT OR UPDATE ON plans FOR EACH ROW EXECUTE FUNCTION public.version_plan_terms();

ALTER TABLE subscriptions ADD COLUMN revision integer, ADD COLUMN cancel_at_end boolean NOT NULL DEFAULT false,
  ADD COLUMN renewed_from uuid UNIQUE REFERENCES subscriptions(id),
  ADD COLUMN grace_until timestamptz, ADD UNIQUE(tenant_id,id),
  ADD FOREIGN KEY(plan_id,revision) REFERENCES plan_terms(plan_id,revision);
ALTER TABLE subscriptions ADD FOREIGN KEY(tenant_id,renewed_from) REFERENCES subscriptions(tenant_id,id);
UPDATE subscriptions SET revision=1 WHERE plan_id IS NOT NULL;
CREATE FUNCTION public.bind_plan_terms() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='UPDATE' AND (NEW.plan_id,NEW.revision) IS DISTINCT FROM (OLD.plan_id,OLD.revision) THEN
    RAISE EXCEPTION 'Assigned terms are immutable; assign a replacement period';
  END IF;
  IF NEW.plan_id IS NOT NULL AND NEW.revision IS NULL THEN
    SELECT max(revision) INTO NEW.revision FROM public.plan_terms WHERE plan_id=NEW.plan_id;
    IF NEW.revision IS NULL THEN RAISE EXCEPTION 'Plan terms unavailable'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bind_plan BEFORE INSERT OR UPDATE OF plan_id,revision ON subscriptions
FOR EACH ROW EXECUTE FUNCTION public.bind_plan_terms();

ALTER TABLE invoices ADD COLUMN currency text CHECK(currency ~ '^[A-Z]{3}$'),
  ADD COLUMN line_items jsonb, ADD UNIQUE(tenant_id,id),
  ADD FOREIGN KEY(tenant_id,subscription_id) REFERENCES subscriptions(tenant_id,id);
ALTER TABLE payment_records ADD FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id);
CREATE TABLE billing_credits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL,invoice_id uuid NOT NULL,
  amount_cents integer NOT NULL CHECK(amount_cents>0),reason text NOT NULL,actor_user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id)
);
CREATE TABLE billing_commands (
  tenant_id uuid NOT NULL REFERENCES tenants(id), command_id uuid NOT NULL,
  fingerprint text NOT NULL,response jsonb NOT NULL, PRIMARY KEY(tenant_id,command_id)
);
ALTER TABLE billing_commands ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_commands ON billing_commands USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
ALTER TABLE billing_credits ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_credits ON billing_credits USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
REVOKE UPDATE,DELETE ON billing_commands,billing_credits,payment_records FROM rag_runtime;
REVOKE UPDATE ON invoices FROM rag_runtime;
GRANT UPDATE(status,paid_at) ON invoices TO rag_runtime;

CREATE VIEW billing_balances WITH (security_invoker=true) AS
SELECT i.*,coalesce(pay.total,0)::integer AS paid_cents,coalesce(cr.total,0)::integer AS credit_cents,
 (i.amount_cents-coalesce(pay.total,0)-coalesce(cr.total,0))::integer AS outstanding_cents
FROM invoices i
LEFT JOIN LATERAL (SELECT sum(amount_cents) total FROM payment_records WHERE tenant_id=i.tenant_id AND invoice_id=i.id) pay ON true
LEFT JOIN LATERAL (SELECT sum(amount_cents) total FROM billing_credits WHERE tenant_id=i.tenant_id AND invoice_id=i.id) cr ON true;
CREATE INDEX credits_invoice ON billing_credits(tenant_id,invoice_id);
CREATE INDEX payments_invoice ON payment_records(tenant_id,invoice_id);

ALTER TABLE subscriptions ADD COLUMN renewal_invoice_id uuid,
  ADD FOREIGN KEY(tenant_id,renewal_invoice_id) REFERENCES invoices(tenant_id,id);
REVOKE DELETE ON invoices FROM rag_runtime;

CREATE TABLE billing_events (
 tenant_id uuid NOT NULL REFERENCES tenants(id),provider text NOT NULL,event_id text NOT NULL,
 digest text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,provider,event_id)
);
ALTER TABLE billing_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_events ON billing_events USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
REVOKE UPDATE,DELETE ON billing_events FROM rag_runtime;
