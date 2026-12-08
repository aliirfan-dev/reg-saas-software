ALTER TABLE conversations ADD CONSTRAINT conversations_tenant_identity UNIQUE(tenant_id,id);
ALTER TABLE support_tickets ADD COLUMN conversation_id uuid,
 ADD CONSTRAINT ticket_conversation_scope FOREIGN KEY(tenant_id,conversation_id)
 REFERENCES conversations(tenant_id,id) ON DELETE SET NULL (conversation_id);
CREATE INDEX ticket_by_conversation ON support_tickets(tenant_id,conversation_id) WHERE conversation_id IS NOT NULL;
