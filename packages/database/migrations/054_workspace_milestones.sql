-- Retain first observations even after source removal. Do not infer missing dates.
CREATE TABLE public.workspace_milestones (
 tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
 step text NOT NULL CHECK (step IN ('chatbot','upload','indexing','allowedWebsite','answered','conversation')),
 observed_at timestamptz NOT NULL,
 PRIMARY KEY (tenant_id,step)
);
ALTER TABLE public.workspace_milestones ENABLE ROW LEVEL SECURITY;
CREATE POLICY milestone_scope ON public.workspace_milestones FOR SELECT USING(tenant_id=app_tenant_id());
REVOKE ALL ON public.workspace_milestones FROM PUBLIC,rag_runtime;
GRANT SELECT ON public.workspace_milestones TO rag_runtime;

CREATE FUNCTION public.record_workspace_milestone() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO public.workspace_milestones(tenant_id,step,observed_at)
  VALUES(NEW.tenant_id,TG_ARGV[0],clock_timestamp())
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END; $$;
REVOKE ALL ON FUNCTION public.record_workspace_milestone() FROM PUBLIC;

CREATE TRIGGER first_assistant AFTER INSERT ON public.chatbots FOR EACH ROW
 EXECUTE FUNCTION public.record_workspace_milestone('chatbot');
CREATE TRIGGER first_allowed_site AFTER INSERT OR UPDATE OF is_active,allowed_domains ON public.chatbots
 FOR EACH ROW WHEN(NEW.is_active AND jsonb_array_length(NEW.allowed_domains)>0)
 EXECUTE FUNCTION public.record_workspace_milestone('allowedWebsite');
CREATE TRIGGER first_upload AFTER UPDATE OF error_code ON public.documents FOR EACH ROW
 WHEN(OLD.error_code='UPLOAD_INCOMPLETE' AND NEW.error_code IS NULL AND NEW.deleted_at IS NULL)
 EXECUTE FUNCTION public.record_workspace_milestone('upload');
CREATE TRIGGER first_index AFTER UPDATE OF status ON public.documents FOR EACH ROW
 WHEN(OLD.status IS DISTINCT FROM NEW.status AND NEW.status='indexed' AND NEW.deleted_at IS NULL)
 EXECUTE FUNCTION public.record_workspace_milestone('indexing');
CREATE TRIGGER first_answer AFTER INSERT ON public.usage_records FOR EACH ROW
 WHEN(NEW.kind='chat' AND NEW.outcome='succeeded')
 EXECUTE FUNCTION public.record_workspace_milestone('answered');

CREATE TRIGGER first_conversation AFTER INSERT ON public.messages FOR EACH ROW
 WHEN(NEW.role='assistant')
 EXECUTE FUNCTION public.record_workspace_milestone('conversation');

-- Legacy evidence only. No reliable historical site activation timestamp exists.
INSERT INTO public.workspace_milestones(tenant_id,step,observed_at)
 SELECT tenant_id,'chatbot',min(created_at) FROM public.chatbots GROUP BY tenant_id
 UNION ALL SELECT tenant_id,'upload',min(created_at) FROM public.documents
 WHERE status IN ('extracting','chunking','embedding','indexed') AND deleted_at IS NULL GROUP BY tenant_id
 UNION ALL SELECT tenant_id,'indexing',min(created_at) FROM public.audit_logs
 WHERE action='document.indexed' AND target_type='document' AND tenant_id IS NOT NULL GROUP BY tenant_id
 UNION ALL SELECT tenant_id,'conversation',min(created_at) FROM public.messages
 WHERE role='assistant' GROUP BY tenant_id
 UNION ALL SELECT tenant_id,'answered',min(created_at) FROM public.usage_records
 WHERE kind='chat' AND outcome='succeeded' GROUP BY tenant_id;
