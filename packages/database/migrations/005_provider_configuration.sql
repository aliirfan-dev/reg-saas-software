ALTER TABLE provider_credentials ADD COLUMN configuration jsonb NOT NULL DEFAULT '{}'::jsonb;
