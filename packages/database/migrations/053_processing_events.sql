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
  'lead.follow_up_due',
  'document.indexed',
  'document.failed',
  'run.awaiting_approval',
  'run.completed',
  'run.failed',
  'usage.rate_limited',
  'usage.unconfirmed'
 ));

-- Security invoker. Keep the outbox in the same transaction as the transition.
CREATE FUNCTION public.capture_processing_event() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE event_name text;
BEGIN
  IF TG_TABLE_NAME = 'documents' THEN
    event_name := CASE NEW.status WHEN 'indexed' THEN 'document.indexed' ELSE 'document.failed' END;
  ELSIF TG_TABLE_NAME = 'agent_runs' THEN
    event_name := CASE NEW.state WHEN 'approval' THEN 'run.awaiting_approval'
                  WHEN 'done' THEN 'run.completed' ELSE 'run.failed' END;
  ELSIF TG_TABLE_NAME = 'usage_records' THEN
    event_name := CASE NEW.failure_code WHEN 'PROVIDER_RATE_LIMITED' THEN 'usage.rate_limited'
                  ELSE 'usage.unconfirmed' END;
  ELSE
    RAISE EXCEPTION 'Unknown processing event source';
  END IF;
  INSERT INTO public.audit_logs(tenant_id,action,target_type,target_id)
  VALUES (NEW.tenant_id,event_name,TG_ARGV[0],NEW.id);
  RETURN NULL;
END; $$;
REVOKE ALL ON FUNCTION public.capture_processing_event() FROM PUBLIC;

CREATE TRIGGER document_processing_outcome AFTER UPDATE OF status ON public.documents
 FOR EACH ROW WHEN (OLD.status IN ('extracting','chunking','embedding')
 AND NEW.status IN ('indexed','failed') AND NEW.deleted_at IS NULL)
 EXECUTE FUNCTION public.capture_processing_event('document');

CREATE TRIGGER run_processing_outcome AFTER UPDATE OF state ON public.agent_runs
 FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state IN ('approval','done','failed'))
 EXECUTE FUNCTION public.capture_processing_event('agent_run');

CREATE TRIGGER usage_processing_failure AFTER INSERT ON public.usage_records
 FOR EACH ROW WHEN (NEW.outcome='failed' AND NEW.failure_code IN ('PROVIDER_RATE_LIMITED','USAGE_UNCONFIRMED'))
 EXECUTE FUNCTION public.capture_processing_event('usage_record');
