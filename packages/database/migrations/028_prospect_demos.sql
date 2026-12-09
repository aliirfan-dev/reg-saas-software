ALTER TABLE leads ADD CONSTRAINT leads_workspace_identity UNIQUE(tenant_id,id);
CREATE TABLE prospect_demos (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 lead_id uuid NOT NULL,
 title text NOT NULL, website text NOT NULL,
 claim_hash text NOT NULL UNIQUE,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 revoked_at timestamptz, converted_at timestamptz, converted_tenant uuid REFERENCES tenants(id),
 FOREIGN KEY(tenant_id,lead_id) REFERENCES leads(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX prospect_demos_directory ON prospect_demos(tenant_id,created_at DESC);
ALTER TABLE prospect_demos ENABLE ROW LEVEL SECURITY;
CREATE POLICY demo_scope ON prospect_demos USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
REVOKE ALL ON prospect_demos FROM PUBLIC,rag_runtime;
GRANT SELECT,INSERT,DELETE ON prospect_demos TO rag_runtime;
GRANT UPDATE(expires_at,revoked_at) ON prospect_demos TO rag_runtime;

-- Possession alone grants no access. The recipient must own a separate active workspace
-- and have verified the same email as the prospect recorded by the originating workspace.
CREATE FUNCTION public.prospect_demo_offer(digest text,claim boolean)
RETURNS TABLE(demo_id uuid,demo_title text,website_url text,previously_claimed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE d public.prospect_demos%ROWTYPE;
BEGIN
 SELECT v.* INTO d FROM public.prospect_demos v
 JOIN public.leads l ON l.tenant_id=v.tenant_id AND l.id=v.lead_id
 JOIN public.tenants src ON src.id=v.tenant_id AND src.status NOT IN('suspended','cancelled','deleting')
 JOIN public.tenant_memberships m ON m.tenant_id=public.app_tenant_id() AND m.user_id=public.app_user_id() AND m.status='active' AND m.role='client_owner'
 JOIN public.tenants dst ON dst.id=m.tenant_id AND dst.status NOT IN('suspended','cancelled','deleting')
 JOIN public.users u ON u.id=m.user_id AND u.status='active' AND lower(u.email)=lower(l.email)
 JOIN public.workspace_email_verification e ON e.user_id=u.id AND e.tenant_id=m.tenant_id AND lower(e.email)=lower(u.email) AND e.verified_at IS NOT NULL
 WHERE v.claim_hash=digest AND v.tenant_id<>m.tenant_id AND v.revoked_at IS NULL AND v.expires_at>clock_timestamp()
 AND (v.converted_tenant IS NULL OR v.converted_tenant=m.tenant_id)
 FOR UPDATE OF v;
 IF NOT FOUND THEN RETURN; END IF;
 IF claim AND d.converted_tenant IS NULL THEN
 UPDATE public.prospect_demos SET converted_tenant=public.app_tenant_id(),converted_at=now() WHERE id=d.id;
 INSERT INTO public.audit_logs(tenant_id,action,target_type,target_id) VALUES(d.tenant_id,'demo.converted','prospect_demo',d.id);
 END IF;
 RETURN QUERY SELECT d.id,d.title,d.website,d.converted_tenant IS NOT NULL;
END; $$;
REVOKE ALL ON FUNCTION public.prospect_demo_offer(text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.prospect_demo_offer(text,boolean) TO rag_runtime;
