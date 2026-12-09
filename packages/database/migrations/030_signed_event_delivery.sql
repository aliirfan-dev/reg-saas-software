CREATE TABLE webhook_subscriptions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL REFERENCES tenants,owner_id uuid NOT NULL REFERENCES users,
 endpoint text NOT NULL,event_type text NOT NULL CHECK(event_type IN('support.opened','demo.converted','workflow.saved')),
 key_version integer NOT NULL DEFAULT 1,encrypted_key bytea NOT NULL,enabled boolean NOT NULL DEFAULT true,
 UNIQUE(tenant_id,id),UNIQUE(tenant_id,endpoint,event_type)
);
CREATE TABLE webhook_deliveries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL,subscription_id uuid NOT NULL,event_id uuid NOT NULL,
 payload jsonb NOT NULL,state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','sending','delivered','dead')),
 attempts integer NOT NULL DEFAULT 0,next_at timestamptz NOT NULL DEFAULT now(),lease uuid,last_status integer,
 created_at timestamptz NOT NULL DEFAULT now(),delivered_at timestamptz,UNIQUE(tenant_id,subscription_id,event_id),
 FOREIGN KEY(tenant_id,subscription_id) REFERENCES webhook_subscriptions(tenant_id,id)
);
CREATE INDEX webhook_due ON webhook_deliveries(tenant_id,next_at) WHERE state IN('pending','sending');
CREATE TABLE webhook_receipts (
 tenant_id uuid NOT NULL REFERENCES tenants,subscription_id uuid NOT NULL,delivery_id uuid NOT NULL,digest text NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,subscription_id,delivery_id)
);
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['webhook_subscriptions','webhook_deliveries','webhook_receipts'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY event_scope ON %I USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id())',t);
 EXECUTE format('REVOKE ALL ON %I FROM PUBLIC,rag_runtime',t);
 EXECUTE format('GRANT SELECT,INSERT ON %I TO rag_runtime',t);
END LOOP; END $$;
GRANT UPDATE ON webhook_subscriptions,webhook_deliveries TO rag_runtime;
CREATE FUNCTION public.queue_audit_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 INSERT INTO public.webhook_deliveries(tenant_id,subscription_id,event_id,payload)
 SELECT NEW.tenant_id,s.id,NEW.id,jsonb_build_object('eventId',NEW.id,'tenantId',NEW.tenant_id,'action',NEW.action,'targetId',NEW.target_id,'occurredAt',NEW.created_at)
 FROM public.webhook_subscriptions s WHERE s.tenant_id=NEW.tenant_id AND s.enabled AND s.event_type=NEW.action
 ON CONFLICT DO NOTHING;
 RETURN NULL;
END; $$;
REVOKE ALL ON FUNCTION public.queue_audit_event() FROM PUBLIC;
CREATE TRIGGER capture_integration_event AFTER INSERT ON audit_logs FOR EACH ROW
 WHEN(NEW.tenant_id IS NOT NULL AND NEW.action IN('support.opened','demo.converted','workflow.saved')) EXECUTE FUNCTION public.queue_audit_event();
