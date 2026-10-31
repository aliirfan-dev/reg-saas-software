CREATE OR REPLACE FUNCTION accept_invitation(invitation_token_hash text, new_password_hash text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE invitation_record invitations%ROWTYPE; accepted_user_id uuid;
BEGIN
  UPDATE invitations SET accepted_at = now()
    WHERE token_hash = invitation_token_hash AND accepted_at IS NULL AND expires_at > now()
    RETURNING * INTO invitation_record;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO users (email, password_hash) VALUES (invitation_record.email, new_password_hash)
    ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, status = 'active'
    RETURNING id INTO accepted_user_id;
  INSERT INTO tenant_memberships (tenant_id, user_id, role, status)
    VALUES (invitation_record.tenant_id, accepted_user_id, invitation_record.role, 'active')
    ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active';
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION accept_invitation(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accept_invitation(text, text) TO rag_runtime;
