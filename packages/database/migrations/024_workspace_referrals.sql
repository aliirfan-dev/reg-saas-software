CREATE TABLE referral_codes (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  code uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE referral_attributions (
  referred_tenant uuid PRIMARY KEY REFERENCES tenants(id),
  referring_tenant uuid NOT NULL REFERENCES tenants(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK(referred_tenant<>referring_tenant)
);
CREATE INDEX referral_attributions_source ON referral_attributions(referring_tenant);
ALTER TABLE referral_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_attributions ENABLE ROW LEVEL SECURITY;
CREATE POLICY referral_code_scope ON referral_codes USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
CREATE POLICY referral_attribution_scope ON referral_attributions FOR SELECT USING(referring_tenant=app_tenant_id() OR referred_tenant=app_tenant_id());
REVOKE ALL ON referral_codes,referral_attributions FROM rag_runtime;
GRANT SELECT,INSERT ON referral_codes TO rag_runtime;
GRANT SELECT ON referral_attributions TO rag_runtime;

-- Resolve an opaque code without granting the application cross-workspace directory access.
CREATE FUNCTION public.claim_workspace_referral(code_input uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE recipient uuid:=public.app_tenant_id(); actor uuid:=public.app_user_id(); source uuid; prior uuid;
BEGIN
  IF NOT EXISTS(SELECT FROM public.tenant_memberships m JOIN public.users u ON u.id=m.user_id JOIN public.tenants t ON t.id=m.tenant_id
    WHERE m.user_id=actor AND m.tenant_id=recipient AND m.role='client_owner' AND m.status='active' AND u.status='active' AND t.status NOT IN('suspended','cancelled','deleting'))
    THEN RETURN 'denied'; END IF;
  SELECT c.tenant_id INTO source FROM public.referral_codes c JOIN public.tenants t ON t.id=c.tenant_id
    WHERE c.code=code_input AND t.status NOT IN('suspended','cancelled','deleting');
  IF source IS NULL OR source=recipient OR EXISTS(SELECT FROM public.tenant_memberships WHERE user_id=actor AND tenant_id=source)
    THEN RETURN 'invalid'; END IF;
  INSERT INTO public.referral_attributions(referred_tenant,referring_tenant) VALUES(recipient,source) ON CONFLICT DO NOTHING;
  IF FOUND THEN
    INSERT INTO public.audit_logs(tenant_id,actor_user_id,action,target_type,target_id) VALUES(recipient,actor,'referral.claimed','tenant',recipient);
    RETURN 'claimed';
  END IF;
  SELECT referring_tenant INTO prior FROM public.referral_attributions WHERE referred_tenant=recipient;
  IF prior=source THEN RETURN 'claimed'; ELSE RETURN 'already_attributed'; END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_workspace_referral(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_workspace_referral(uuid) TO rag_runtime;
