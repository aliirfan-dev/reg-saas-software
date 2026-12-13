-- Keep existing deliveries and the v1 envelope. Only explicitly subscribed actions are queued.
ALTER TABLE webhook_subscriptions DROP CONSTRAINT webhook_subscriptions_event_type_check,
 ADD CONSTRAINT webhook_subscriptions_event_type_check CHECK (event_type IN (
  'support.opened',
  'support.replied',
  'support.in_progress',
  'support.waiting_for_customer',
  'support.escalated',
  'support.resolved',
  'support.closed',
  'support.triaged',
  'support.feedback',
  'demo.created',
  'demo.renew',
  'demo.revoke',
  'demo.purge',
  'demo.converted',
  'demo.accepted',
  'workflow.saved',
  'workflow.submitted',
  'workflow.approve',
  'workflow.cancel',
  'workflow.archived',
  'workflow.active',
  'workflow.paused',
  'workflow.restore',
  'invoice.created',
  'invoice.zero_balance_settled',
  'invoice.credited',
  'payment.recorded',
  'payment.unconfirmed',
  'subscription.assigned',
  'subscription.settled',
  'subscription.renewed',
  'subscription.cancel-now',
  'subscription.cancel-at-end',
  'subscription.suspend',
  'subscription.resume',
  'subscription.enable-renewal-invoicing',
  'subscription.disable-renewal-invoicing',
  'customer.profile_updated',
  'support_agent.revoked',
  'lead.follow_up_due'
 ));

ALTER TABLE webhook_deliveries DROP CONSTRAINT webhook_deliveries_state_check,
 ADD CONSTRAINT webhook_deliveries_state_check CHECK(state IN ('pending','sending','delivered','dead','cancelled'));
ALTER TABLE leads ADD COLUMN follow_up_event uuid;
CREATE INDEX leads_pending_follow_up ON leads(tenant_id,follow_up,id)
 WHERE follow_up IS NOT NULL AND status<>'closed' AND follow_up_event IS NULL;
CREATE FUNCTION public.clear_due_event() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.follow_up IS DISTINCT FROM OLD.follow_up OR NEW.status='closed' THEN
  NEW.follow_up_event := NULL;
 END IF;
 RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.clear_due_event() FROM PUBLIC;
CREATE TRIGGER clear_follow_up BEFORE UPDATE OF status,follow_up ON leads
 FOR EACH ROW EXECUTE FUNCTION public.clear_due_event();
