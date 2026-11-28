CREATE INDEX IF NOT EXISTS knowledge_sources_tenant_chatbot_idx
  ON knowledge_sources (tenant_id, chatbot_id);
CREATE INDEX IF NOT EXISTS embeddings_tenant_model_dimensions_idx
  ON embeddings (tenant_id, model, dimensions);
