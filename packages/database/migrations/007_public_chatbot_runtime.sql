CREATE OR REPLACE FUNCTION public_chatbot_lookup(bot_public_id uuid)
RETURNS TABLE (
  id uuid, tenant_id uuid, public_id uuid, name text, welcome_message text,
  language text, response_style text, branding jsonb, suggested_prompts jsonb,
  allowed_domains jsonb
) LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT id, tenant_id, public_id, name, welcome_message, language, response_style,
         branding, suggested_prompts, allowed_domains
  FROM chatbots
  WHERE public_id = bot_public_id AND is_active = true
$$;
REVOKE ALL ON FUNCTION public_chatbot_lookup(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_chatbot_lookup(uuid) TO rag_runtime;
