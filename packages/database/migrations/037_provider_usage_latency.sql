ALTER TABLE usage_records
  ADD COLUMN duration_ms integer CHECK (duration_ms >= 0);

CREATE INDEX usage_records_chatbot_created_idx
  ON usage_records(tenant_id, chatbot_id, created_at)
  WHERE chatbot_id IS NOT NULL;
