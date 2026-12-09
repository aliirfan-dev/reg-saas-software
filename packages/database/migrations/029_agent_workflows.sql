CREATE TABLE agent_workflows (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL REFERENCES tenants,owner_id uuid NOT NULL REFERENCES users,
 name text NOT NULL,state text NOT NULL CHECK(state IN('active','paused','archived')),revision integer NOT NULL,
 trigger_kind text NOT NULL CHECK(trigger_kind IN('manual','interval','support.opened')),interval_minutes integer CHECK(interval_minutes BETWEEN 15 AND 43200),
 next_at timestamptz,UNIQUE(tenant_id,id)
);
CREATE TABLE agent_workflow_versions(
 tenant_id uuid NOT NULL,workflow_id uuid NOT NULL,revision integer NOT NULL,steps jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,workflow_id,revision), FOREIGN KEY(tenant_id,workflow_id) REFERENCES agent_workflows(tenant_id,id)
);
CREATE TABLE agent_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL,workflow_id uuid NOT NULL,revision integer NOT NULL,request_key text NOT NULL,
 input text NOT NULL,actor_id uuid NOT NULL REFERENCES users,state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','calling','approval','done','failed','cancelled')),
 step integer NOT NULL DEFAULT 0,attempt integer NOT NULL DEFAULT 0,next_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(),deadline timestamptz NOT NULL DEFAULT now()+interval '24 hours',result jsonb,error text,
 UNIQUE(tenant_id,workflow_id,request_key),UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,workflow_id,revision) REFERENCES agent_workflow_versions(tenant_id,workflow_id,revision)
);
CREATE TABLE agent_run_steps(
 tenant_id uuid NOT NULL,run_id uuid NOT NULL,step integer NOT NULL,kind text NOT NULL,detail jsonb NOT NULL,recorded_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,run_id,step),FOREIGN KEY(tenant_id,run_id) REFERENCES agent_runs(tenant_id,id)
);
CREATE INDEX runnable_agent_tasks ON agent_runs(tenant_id,next_at) WHERE state IN('queued','calling','approval');
CREATE INDEX scheduled_agent_workflows ON agent_workflows(tenant_id,next_at) WHERE state='active';
ALTER TABLE chatbots ADD COLUMN allow_workflow_rag boolean NOT NULL DEFAULT false;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['agent_workflows','agent_workflow_versions','agent_runs','agent_run_steps'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY workflow_scope ON %I USING(tenant_id=app_tenant_id()) WITH CHECK(tenant_id=app_tenant_id())',t);
 EXECUTE format('REVOKE ALL ON %I FROM PUBLIC,rag_runtime',t);
 EXECUTE format('GRANT SELECT,INSERT ON %I TO rag_runtime',t);
END LOOP; END $$;
GRANT UPDATE ON agent_workflows,agent_runs TO rag_runtime;
CREATE FUNCTION public.queue_support_workflows() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 -- Serialize the event fan-out against run submissions in this workspace.
 PERFORM pg_advisory_xact_lock(hashtextextended('workflow:'||NEW.tenant_id::text,0));
 WITH available AS (
 SELECT greatest(0,32-count(*)) AS slots FROM public.agent_runs
 WHERE tenant_id=NEW.tenant_id AND state IN('queued','calling','approval')
 ), matching AS (
 SELECT w.*,row_number() OVER(ORDER BY w.id) AS position FROM public.agent_workflows w
 WHERE w.tenant_id=NEW.tenant_id AND w.state='active' AND w.trigger_kind='support.opened'
 )
 INSERT INTO public.agent_runs(tenant_id,workflow_id,revision,request_key,input,actor_id,state,error)
 SELECT w.tenant_id,w.id,w.revision,'ticket:'||NEW.id,left(NEW.subject||E'\n'||NEW.description,2000),w.owner_id,
 CASE WHEN w.position<=a.slots THEN 'queued' ELSE 'failed' END,
 CASE WHEN w.position>a.slots THEN 'CAPACITY_EXCEEDED' END
 FROM matching w CROSS JOIN available a ON CONFLICT DO NOTHING;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.queue_support_workflows() FROM PUBLIC;
CREATE TRIGGER enqueue_case_workflows AFTER INSERT ON support_tickets FOR EACH ROW EXECUTE FUNCTION public.queue_support_workflows();
