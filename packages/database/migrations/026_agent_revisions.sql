CREATE TABLE agent_revisions (
  chatbot_id uuid NOT NULL REFERENCES chatbots(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  revision bigint NOT NULL CHECK (revision > 0),
  instructions text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(chatbot_id,revision)
);
INSERT INTO agent_revisions(chatbot_id,tenant_id,revision,instructions)
SELECT id,tenant_id,1,instructions FROM chatbots;
ALTER TABLE agent_revisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY agent_revision_scope ON agent_revisions FOR SELECT USING (tenant_id=app_tenant_id());
REVOKE ALL ON agent_revisions FROM PUBLIC,rag_runtime;
GRANT SELECT ON agent_revisions TO rag_runtime;

-- Updates to the parent row serialize writers, including the original chatbot PATCH route.
CREATE FUNCTION public.capture_agent_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 INSERT INTO public.agent_revisions(chatbot_id,tenant_id,revision,instructions)
 SELECT NEW.id,NEW.tenant_id,COALESCE(max(revision),0)+1,NEW.instructions
 FROM public.agent_revisions WHERE chatbot_id=NEW.id;
 RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_agent_revision() FROM PUBLIC;
CREATE TRIGGER initial_agent_revision AFTER INSERT ON chatbots FOR EACH ROW EXECUTE FUNCTION public.capture_agent_revision();
CREATE TRIGGER changed_agent_revision AFTER UPDATE OF instructions ON chatbots FOR EACH ROW
WHEN (OLD.instructions IS DISTINCT FROM NEW.instructions) EXECUTE FUNCTION public.capture_agent_revision();
