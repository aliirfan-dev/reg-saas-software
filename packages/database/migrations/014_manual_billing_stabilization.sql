-- A global plan event has no tenant_id. Keep the existing audit RLS policies intact.
-- Only documented numeric entitlements belong in audit metadata, even for legacy plans.
CREATE FUNCTION public.plan_audit_snapshot(p public.plans) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('name',p.name,'amount_cents',p.amount_cents,
    'billing_interval',p.billing_interval,'is_active',p.is_active,
    'limits',coalesce((SELECT jsonb_object_agg(key,value) FROM
      jsonb_each(CASE WHEN jsonb_typeof(p.limits)='object' THEN p.limits ELSE '{}'::jsonb END)
      WHERE key IN ('chatbots','documents','storageBytes','requests','tokens')
      AND jsonb_typeof(value)='number'),'{}'::jsonb))
$$;
REVOKE ALL ON FUNCTION public.plan_audit_snapshot(public.plans) FROM PUBLIC;

CREATE FUNCTION public.audit_plan_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor uuid;
  session_digest text := nullif(current_setting('app.plan_session_digest',true),'');
  prior jsonb;
  current_plan jsonb;
  event text;
BEGIN
  IF session_digest IS NOT NULL THEN
    SELECT u.id INTO STRICT actor FROM public.sessions s JOIN public.users u ON u.id=s.user_id
      WHERE s.token_hash=session_digest AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      AND u.status='active' AND u.is_super_admin;
  END IF;
  -- Direct maintenance writes have no authenticated application actor.
  current_plan := public.plan_audit_snapshot(NEW);
  IF TG_OP='UPDATE' THEN
    prior := public.plan_audit_snapshot(OLD);
  END IF;
  IF TG_OP='INSERT' OR (prior - 'is_active') IS DISTINCT FROM (current_plan - 'is_active') THEN
    event := CASE WHEN TG_OP='INSERT' THEN 'plan.created' ELSE 'plan.updated' END;
    INSERT INTO public.audit_logs(actor_user_id,action,target_type,target_id,metadata)
      VALUES(actor,event,'plan',NEW.id,jsonb_build_object('before',prior,'after',current_plan));
  END IF;
  IF TG_OP='UPDATE' AND OLD.is_active IS DISTINCT FROM NEW.is_active THEN
    INSERT INTO public.audit_logs(actor_user_id,action,target_type,target_id,metadata)
      VALUES(actor,CASE WHEN NEW.is_active THEN 'plan.activated' ELSE 'plan.deactivated' END,
        'plan',NEW.id,jsonb_build_object('before',prior,'after',current_plan));
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.audit_plan_change() FROM PUBLIC;
CREATE TRIGGER plan_change AFTER INSERT OR UPDATE ON public.plans
  FOR EACH ROW EXECUTE FUNCTION public.audit_plan_change();

-- Stop instead of inventing a settlement for contradictory legacy records.
LOCK TABLE public.invoices,public.payment_records IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM public.invoices i WHERE i.amount_cents=0 AND i.status='open'
    AND (i.paid_at IS NOT NULL OR EXISTS (SELECT FROM public.payment_records p WHERE p.invoice_id=i.id))) THEN
    RAISE EXCEPTION 'Open zero-balance invoice has payment evidence; review before migration';
  END IF;
  IF EXISTS (SELECT FROM public.invoices i WHERE i.status='settled_zero' AND
    (i.amount_cents<>0 OR i.paid_at IS NOT NULL OR EXISTS
      (SELECT FROM public.payment_records p WHERE p.invoice_id=i.id))) THEN
    RAISE EXCEPTION 'Inconsistent zero-balance settlement; review before migration';
  END IF;
END $$;
WITH settled AS (
  UPDATE public.invoices SET status='settled_zero' WHERE amount_cents=0 AND status='open'
  RETURNING id,tenant_id
)
INSERT INTO public.audit_logs(tenant_id,action,target_type,target_id)
SELECT tenant_id,'invoice.zero_balance_settled','invoice',id FROM settled;
ALTER TABLE public.invoices ADD CONSTRAINT invoice_zero_balance_state CHECK (
  (amount_cents <> 0 OR status <> 'open') AND
  (status <> 'settled_zero' OR (amount_cents = 0 AND paid_at IS NULL))
);
