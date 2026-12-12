ALTER TABLE usage_records
  ADD COLUMN agent_run_id uuid,
  ADD CONSTRAINT usage_records_agent_run_same_tenant
    FOREIGN KEY (tenant_id, agent_run_id)
    REFERENCES agent_runs(tenant_id, id)
    ON DELETE SET NULL (agent_run_id);

CREATE INDEX usage_records_agent_run_created_idx
  ON usage_records(tenant_id, agent_run_id, created_at)
  WHERE agent_run_id IS NOT NULL;
