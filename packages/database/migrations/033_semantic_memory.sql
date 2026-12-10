ALTER TABLE chatbots
  ADD COLUMN auto_memory_capture_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE agent_memories
  ADD COLUMN origin text NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','automatic')),
  ADD COLUMN embedding vector,
  ADD COLUMN embedding_provider text,
  ADD COLUMN embedding_model text,
  ADD COLUMN embedding_dimensions integer,
  ADD CONSTRAINT agent_memory_embedding_metadata CHECK (
    (embedding IS NULL AND embedding_provider IS NULL AND embedding_model IS NULL AND embedding_dimensions IS NULL)
    OR
    (embedding IS NOT NULL AND embedding_provider IS NOT NULL AND embedding_model IS NOT NULL
      AND embedding_dimensions > 0 AND vector_dims(embedding)=embedding_dimensions)
  );

CREATE INDEX agent_memories_semantic_scope
  ON agent_memories(tenant_id,owner_user_id,chatbot_id,expires_at,embedding_model,embedding_dimensions)
  WHERE embedding IS NOT NULL;

GRANT UPDATE(auto_memory_capture_enabled) ON chatbots TO rag_runtime;
