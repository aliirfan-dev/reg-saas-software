-- Cross-tenant read projection. Tenant-bound queries keep their existing policies.
-- Exclude free-form metadata and require a current, active Super Admin session.
CREATE FUNCTION public.admin_audit_events(
  session_digest text, tenant_filter uuid, action_filter text,
  since_time timestamptz, before_time timestamptz, page_offset integer, row_limit integer
)
RETURNS TABLE (id uuid, tenant_id uuid, tenant_name text, actor_user_id uuid,
  action text, target_type text, target_id uuid, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.id, a.tenant_id, t.name, a.actor_user_id, a.action, a.target_type, a.target_id, a.created_at
  FROM public.audit_logs a LEFT JOIN public.tenants t ON t.id = a.tenant_id
  WHERE EXISTS (
    SELECT 1 FROM public.sessions s JOIN public.users u ON u.id = s.user_id
    WHERE s.token_hash = session_digest AND s.revoked_at IS NULL AND s.expires_at > now()
      AND u.is_super_admin AND u.status = 'active'
  )
    AND (tenant_filter IS NULL OR a.tenant_id = tenant_filter)
    AND (action_filter IS NULL OR a.action = action_filter)
    AND (since_time IS NULL OR a.created_at >= since_time)
    AND (before_time IS NULL OR a.created_at < before_time)
  ORDER BY a.created_at DESC, a.id DESC
  LIMIT LEAST(GREATEST(row_limit, 1), 101) OFFSET GREATEST(page_offset, 0)
$$;
REVOKE ALL ON FUNCTION public.admin_audit_events(text,uuid,text,timestamptz,timestamptz,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_audit_events(text,uuid,text,timestamptz,timestamptz,integer,integer) TO rag_runtime;
CREATE INDEX audit_logs_time_id ON public.audit_logs(created_at DESC,id DESC);
CREATE INDEX audit_logs_tenant_time_id ON public.audit_logs(tenant_id,created_at DESC,id DESC);
