ALTER TABLE chatbots
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN workflow_approval_required boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT archived_assistant_inactive CHECK (
    archived_at IS NULL OR (NOT is_active AND NOT allow_workflow_rag)
  );

-- A policy approval authorizes only the pending assistant step and its
-- configuration revision. A normal graph approval advances past its node.
ALTER TABLE agent_runs
  ADD COLUMN approval_revision bigint,
  ADD COLUMN approved_step integer,
  ADD COLUMN approved_revision bigint;
