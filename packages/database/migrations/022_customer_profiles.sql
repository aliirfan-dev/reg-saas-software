CREATE TABLE customer_profiles (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  business_name text NOT NULL CHECK(length(business_name) BETWEEN 1 AND 160),
  industry text CHECK(length(industry) BETWEEN 1 AND 120),
  country_code text CHECK(country_code ~ '^[A-Z]{2}$'),
  time_zone text NOT NULL,
  contact_phone text CHECK(contact_phone ~ '^\+[1-9][0-9]{6,14}$'),
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE customer_profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY customer_profile_scope ON customer_profiles USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id());
REVOKE ALL ON customer_profiles FROM rag_runtime;
GRANT SELECT,INSERT,UPDATE(business_name,industry,country_code,time_zone,contact_phone,revision,updated_at) ON customer_profiles TO rag_runtime;
