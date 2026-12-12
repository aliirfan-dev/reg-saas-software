ALTER TABLE provider_credentials
  ADD CONSTRAINT provider_credentials_tenant_id_pair UNIQUE (tenant_id,id);

ALTER TABLE chatbots
  ADD COLUMN chat_provider_credential_id uuid,
  ADD CONSTRAINT chatbots_chat_provider_same_tenant
    FOREIGN KEY (tenant_id,chat_provider_credential_id)
    REFERENCES provider_credentials(tenant_id,id)
    ON DELETE RESTRICT;

CREATE INDEX chatbots_chat_provider_credential_idx
  ON chatbots(tenant_id,chat_provider_credential_id)
  WHERE chat_provider_credential_id IS NOT NULL;
