ALTER TABLE agent_revisions
  ADD COLUMN configuration jsonb;

-- Only the latest historical instruction revision can be paired honestly with
-- the current non-instruction settings. Older revisions remain instruction-only.
WITH latest AS (
  SELECT DISTINCT ON (chatbot_id) chatbot_id, revision
  FROM agent_revisions
  ORDER BY chatbot_id, revision DESC
)
UPDATE agent_revisions r
SET configuration = jsonb_build_object(
  'instructions', r.instructions,
  'welcomeMessage', b.welcome_message,
  'language', b.language,
  'responseStyle', b.response_style,
  'chatProviderCredentialId', b.chat_provider_credential_id,
  'branding', b.branding,
  'allowedDomains', b.allowed_domains,
  'workspaceMemoryEnabled', b.workspace_memory_enabled,
  'personalMemoryEnabled', b.personal_memory_enabled,
  'autoMemoryCaptureEnabled', b.auto_memory_capture_enabled
)
FROM latest l
JOIN chatbots b ON b.id = l.chatbot_id
WHERE r.chatbot_id = l.chatbot_id AND r.revision = l.revision;

CREATE OR REPLACE FUNCTION public.capture_agent_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 INSERT INTO public.agent_revisions(chatbot_id,tenant_id,revision,instructions,configuration)
 SELECT NEW.id,NEW.tenant_id,COALESCE(max(revision),0)+1,NEW.instructions,
        jsonb_build_object(
          'instructions', NEW.instructions,
          'welcomeMessage', NEW.welcome_message,
          'language', NEW.language,
          'responseStyle', NEW.response_style,
          'chatProviderCredentialId', NEW.chat_provider_credential_id,
          'branding', NEW.branding,
          'allowedDomains', NEW.allowed_domains,
          'workspaceMemoryEnabled', NEW.workspace_memory_enabled,
          'personalMemoryEnabled', NEW.personal_memory_enabled,
          'autoMemoryCaptureEnabled', NEW.auto_memory_capture_enabled
        )
 FROM public.agent_revisions WHERE chatbot_id=NEW.id;
 RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS changed_agent_revision ON chatbots;
CREATE TRIGGER changed_agent_revision
AFTER UPDATE OF instructions,welcome_message,language,response_style,chat_provider_credential_id,
  branding,allowed_domains,workspace_memory_enabled,personal_memory_enabled,auto_memory_capture_enabled
ON chatbots FOR EACH ROW
WHEN (OLD.instructions IS DISTINCT FROM NEW.instructions
   OR OLD.welcome_message IS DISTINCT FROM NEW.welcome_message
   OR OLD.language IS DISTINCT FROM NEW.language
   OR OLD.response_style IS DISTINCT FROM NEW.response_style
   OR OLD.chat_provider_credential_id IS DISTINCT FROM NEW.chat_provider_credential_id
   OR OLD.branding IS DISTINCT FROM NEW.branding
   OR OLD.allowed_domains IS DISTINCT FROM NEW.allowed_domains
   OR OLD.workspace_memory_enabled IS DISTINCT FROM NEW.workspace_memory_enabled
   OR OLD.personal_memory_enabled IS DISTINCT FROM NEW.personal_memory_enabled
   OR OLD.auto_memory_capture_enabled IS DISTINCT FROM NEW.auto_memory_capture_enabled)
EXECUTE FUNCTION public.capture_agent_revision();
