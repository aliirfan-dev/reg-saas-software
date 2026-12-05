-- Existing invoices retain their original amount, description and unknown currency.
CREATE FUNCTION public.valid_invoice_items(items jsonb, expected integer) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE item jsonb; total numeric:=0; qty numeric; price numeric;
BEGIN
 IF jsonb_typeof(items) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
 IF jsonb_array_length(items) NOT BETWEEN 1 AND 100 THEN RETURN false; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(items) LOOP
  IF jsonb_typeof(item->'description') IS DISTINCT FROM 'string' OR length(trim(item->>'description')) NOT BETWEEN 1 AND 250
    OR jsonb_typeof(item->'quantity') IS DISTINCT FROM 'number' OR jsonb_typeof(item->'unitAmount') IS DISTINCT FROM 'number' THEN RETURN false; END IF;
  qty:=(item->>'quantity')::numeric; price:=(item->>'unitAmount')::numeric;
  IF qty<>trunc(qty) OR price<>trunc(price) OR qty NOT BETWEEN 1 AND 2147483647 OR price NOT BETWEEN 0 AND 2147483647 THEN RETURN false; END IF;
  total:=total+qty*price;
 END LOOP;
 RETURN total=expected;
END $$;
ALTER TABLE invoices ADD CONSTRAINT invoice_snapshot_total CHECK(
 (currency IS NULL AND line_items IS NULL) OR
 (currency IS NOT NULL AND public.valid_invoice_items(line_items,amount_cents))
);

CREATE FUNCTION public.check_invoice_allocation() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
DECLARE payable text; balance integer;
BEGIN
 SELECT status INTO payable FROM public.invoices WHERE id=NEW.invoice_id AND tenant_id=NEW.tenant_id FOR UPDATE;
 IF payable IS DISTINCT FROM 'open' THEN RAISE EXCEPTION 'Invoice is not open for allocation'; END IF;
 SELECT outstanding_cents INTO STRICT balance FROM public.billing_balances WHERE id=NEW.invoice_id AND tenant_id=NEW.tenant_id;
 IF NEW.amount_cents<=0 OR NEW.amount_cents>balance THEN RAISE EXCEPTION 'Allocation outside remaining balance'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER validate_manual_payment BEFORE INSERT ON payment_records FOR EACH ROW EXECUTE FUNCTION public.check_invoice_allocation();
CREATE TRIGGER validate_invoice_credit BEFORE INSERT ON billing_credits FOR EACH ROW EXECUTE FUNCTION public.check_invoice_allocation();
REVOKE DELETE ON plans FROM rag_runtime;

CREATE TABLE billing_payment_issues(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL, invoice_id uuid NOT NULL,
 reason text NOT NULL CHECK(reason IN ('not_received','bank_rejected')),recorded_by uuid REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id)
);
ALTER TABLE billing_payment_issues ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_issues ON billing_payment_issues USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
REVOKE UPDATE,DELETE ON billing_payment_issues FROM rag_runtime;
