DROP FUNCTION accept_invitation(text, text);
CREATE FUNCTION accept_invitation(invitation_token_hash text, new_password_hash text, authenticated_user uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE invitation_record public.invitations%ROWTYPE; accepted_user_id uuid;
BEGIN
  SELECT * INTO invitation_record FROM public.invitations
    WHERE token_hash = invitation_token_hash AND accepted_at IS NULL AND expires_at > clock_timestamp()
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF authenticated_user IS NOT NULL THEN
    SELECT id INTO accepted_user_id FROM public.users
      WHERE id = authenticated_user AND email = invitation_record.email AND status = 'active'
      FOR UPDATE;
  ELSIF new_password_hash IS NOT NULL THEN
    INSERT INTO public.users (email,password_hash) VALUES (invitation_record.email,new_password_hash)
      ON CONFLICT (email) DO NOTHING RETURNING id INTO accepted_user_id;
  END IF;
  IF accepted_user_id IS NULL THEN RETURN false; END IF;
  INSERT INTO public.tenant_memberships (tenant_id,user_id,role,status)
    VALUES (invitation_record.tenant_id,accepted_user_id,invitation_record.role,'active')
    ON CONFLICT (tenant_id,user_id) DO NOTHING;
  UPDATE public.invitations SET accepted_at=now() WHERE id=invitation_record.id;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION accept_invitation(text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accept_invitation(text,text,uuid) TO rag_runtime;

CREATE OR REPLACE FUNCTION public_chatbot_lookup(bot_public_id uuid)
RETURNS TABLE (
  id uuid, tenant_id uuid, public_id uuid, name text, welcome_message text,
  language text, response_style text, branding jsonb, suggested_prompts jsonb,
  allowed_domains jsonb
) LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT b.id, b.tenant_id, b.public_id, b.name, b.welcome_message, language, response_style,
         branding, suggested_prompts, allowed_domains
  FROM chatbots b JOIN tenants t ON t.id=b.tenant_id
  WHERE public_id = bot_public_id AND is_active = true AND t.status NOT IN ('suspended','cancelled','deleting')
$$;
REVOKE ALL ON FUNCTION public_chatbot_lookup(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public_chatbot_lookup(uuid) TO rag_runtime;
