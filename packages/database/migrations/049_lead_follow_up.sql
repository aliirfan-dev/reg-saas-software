ALTER TABLE leads ADD COLUMN revision integer NOT NULL DEFAULT 0 CHECK(revision>=0),
 ADD COLUMN follow_up date;
CREATE INDEX leads_due ON leads(tenant_id,follow_up,id) WHERE follow_up IS NOT NULL AND status<>'closed';
CREATE INDEX leads_segment ON leads(tenant_id,status,created_at DESC,id DESC);
CREATE INDEX leads_history ON audit_logs(tenant_id,target_id,created_at DESC) WHERE action='lead.updated';
CREATE INDEX demo_attribution ON prospect_demos(tenant_id,lead_id);
