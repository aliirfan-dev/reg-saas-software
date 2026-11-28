-- Only the migration owner maintains this table. Migration 001 granted
-- application DML on all public tables, including the pre-existing ledger.
REVOKE ALL PRIVILEGES ON TABLE public.schema_migrations FROM PUBLIC, rag_runtime;
