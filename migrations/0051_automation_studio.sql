BEGIN;
-- Automation Studio foundation (workstream 4, first increment): safe
-- declarative, versioned automations. A definition names one canonical
-- domain-event trigger, typed conditions over the event payload and a
-- referenced-resource snapshot, branches, duration waits, and actions drawn
-- only from the allowlisted canonical-command catalog in @platform/automation.
-- There is no arbitrary JavaScript/Python/SQL/raw-HTTP step kind.
--
-- Execution never bypasses the canonical command path: the worker runs each
-- action through CommandExecutor with a per-tenant automation service
-- identity (subject automation:<automation_id>), so RBAC/OPA, approval for
-- HIGH-risk actions, idempotency, audit and outbox behave exactly as for a
-- human invocation. Publishing requires the publisher to hold every action
-- permission in the definition (enforced in the API service).
--
-- Wait/approval handling this increment is a leased due-step processor in the
-- worker (runs.next_step_at + lease columns), not a Temporal
-- AutomationWorkflow: the processor/supervisor pattern already exists, the
-- run state is a small serializable program counter, and a workflow family
-- can replace the scheduler later without changing definitions or evidence.
-- See docs/AUTOMATION_STUDIO.md.
--
-- Permissions automation.* already exist in the 0002 catalog and role
-- templates; this migration only backfills instantiated system roles.

CREATE SCHEMA IF NOT EXISTS automation;
GRANT USAGE ON SCHEMA automation TO platform_app;

CREATE TABLE automation.automations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 240),
  description text CHECK (description IS NULL OR length(description) <= 2000),
  status text NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT', 'ENABLED', 'DISABLED', 'ARCHIVED')),
  -- The draft being edited. Publishing freezes it into automation.versions;
  -- the draft itself never executes.
  draft_definition jsonb NOT NULL,
  draft_trigger_event_type text NOT NULL
    CHECK (length(trim(draft_trigger_event_type)) BETWEEN 3 AND 160),
  current_version_id uuid,
  current_version_number integer CHECK (current_version_number IS NULL OR current_version_number >= 1),
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name),
  CHECK (status <> 'ENABLED' OR current_version_id IS NOT NULL)
);
CREATE INDEX automation_automations_status_idx
  ON automation.automations (tenant_id, status, updated_at DESC);
CREATE TRIGGER automations_touch_updated_at
  BEFORE UPDATE ON automation.automations
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- Published versions are immutable: a run always executes the exact
-- definition it started with, even after the draft moves on.
CREATE TABLE automation.versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  automation_id uuid NOT NULL,
  version_number integer NOT NULL CHECK (version_number >= 1),
  definition jsonb NOT NULL,
  trigger_event_type text NOT NULL
    CHECK (length(trim(trigger_event_type)) BETWEEN 3 AND 160),
  definition_hash text NOT NULL CHECK (definition_hash ~ '^[0-9a-f]{64}$'),
  published_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, automation_id, version_number),
  FOREIGN KEY (tenant_id, automation_id)
    REFERENCES automation.automations(tenant_id, id) ON DELETE CASCADE
);
-- The event consumer matches enabled automations by trigger event type.
CREATE INDEX automation_versions_trigger_idx
  ON automation.versions (tenant_id, trigger_event_type);

ALTER TABLE automation.automations
  ADD CONSTRAINT automation_automations_current_version_fk
  FOREIGN KEY (tenant_id, current_version_id)
  REFERENCES automation.versions(tenant_id, id) ON DELETE SET NULL (current_version_id);

CREATE OR REPLACE FUNCTION automation.prevent_version_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Published automation versions are immutable';
END;
$$;
CREATE TRIGGER automation_versions_immutable
  BEFORE UPDATE OR DELETE ON automation.versions
  FOR EACH ROW EXECUTE FUNCTION automation.prevent_version_mutation();

-- One run per (automation, version, triggering event): duplicate event
-- delivery can never create a second run. The unique constraint is the
-- idempotency boundary; the consumer inserts ON CONFLICT DO NOTHING.
CREATE TABLE automation.runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  automation_id uuid NOT NULL,
  version_id uuid NOT NULL,
  version_number integer NOT NULL CHECK (version_number >= 1),
  trigger_event_id uuid NOT NULL,
  trigger_event_type text NOT NULL
    CHECK (length(trim(trigger_event_type)) BETWEEN 3 AND 160),
  resource_type text NOT NULL CHECK (length(trim(resource_type)) BETWEEN 1 AND 160),
  resource_id text NOT NULL CHECK (length(trim(resource_id)) BETWEEN 1 AND 300),
  correlation_id text CHECK (correlation_id IS NULL OR length(correlation_id) <= 300),
  status text NOT NULL DEFAULT 'RUNNING'
    CHECK (status IN ('RUNNING', 'WAITING', 'WAITING_APPROVAL', 'COMPLETED', 'FAILED', 'CANCELLED')),
  -- Frozen run context: event payload + referenced-resource snapshot taken at
  -- run creation, so conditions evaluate the same facts on every resume.
  context jsonb NOT NULL,
  -- Serializable program counter (frames stack) owned by @platform/automation.
  state jsonb NOT NULL,
  approval_id uuid,
  next_step_at timestamptz,
  lease_owner text CHECK (lease_owner IS NULL OR length(lease_owner) <= 200),
  lease_expires_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 2000),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, automation_id, version_id, trigger_event_id),
  FOREIGN KEY (tenant_id, automation_id)
    REFERENCES automation.automations(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, version_id)
    REFERENCES automation.versions(tenant_id, id) ON DELETE CASCADE,
  CHECK ((status IN ('COMPLETED', 'FAILED', 'CANCELLED')) = (finished_at IS NOT NULL)),
  CHECK (status <> 'WAITING_APPROVAL' OR approval_id IS NOT NULL)
);
CREATE INDEX automation_runs_list_idx
  ON automation.runs (tenant_id, automation_id, created_at DESC);
-- Due-step processor claim scan: waiting runs whose resume time has arrived
-- (approval waits are re-checked on the same cadence via next_step_at).
CREATE INDEX automation_runs_due_idx
  ON automation.runs (next_step_at, lease_expires_at)
  WHERE status IN ('RUNNING', 'WAITING', 'WAITING_APPROVAL');
CREATE TRIGGER automation_runs_touch_updated_at
  BEFORE UPDATE ON automation.runs
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- Append-only step evidence: every condition verdict, wait, approval park and
-- action outcome, in execution order. Never updated or deleted.
CREATE TABLE automation.run_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  run_id uuid NOT NULL,
  sequence integer NOT NULL CHECK (sequence >= 1),
  step_key text NOT NULL CHECK (length(trim(step_key)) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('condition', 'wait', 'action')),
  outcome text NOT NULL
    CHECK (outcome IN ('matched', 'not_matched', 'waiting', 'completed', 'approval_required', 'failed')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id, sequence),
  FOREIGN KEY (tenant_id, run_id)
    REFERENCES automation.runs(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX automation_run_steps_run_idx
  ON automation.run_steps (tenant_id, run_id, sequence);

CREATE OR REPLACE FUNCTION automation.prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Automation run step evidence is append-only';
END;
$$;
CREATE TRIGGER automation_run_steps_append_only
  BEFORE UPDATE OR DELETE ON automation.run_steps
  FOR EACH ROW EXECUTE FUNCTION automation.prevent_append_only_mutation();

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'automation.automations', 'automation.versions',
    'automation.runs', 'automation.run_steps'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())',
      target
    );
  END LOOP;
END;
$$;

-- Cross-tenant due-run claim for the worker's leased due-step processor,
-- following the tickets.claim_due_sla_tickets pattern: SECURITY DEFINER so
-- the NOBYPASSRLS runtime role can discover due runs, but it only returns
-- ids and stamps a lease; all run reads/writes then re-enter a tenant
-- transaction under RLS.
CREATE OR REPLACE FUNCTION automation.claim_due_runs(
  p_worker_id text,
  p_batch_size integer DEFAULT 50
)
RETURNS TABLE (id uuid, tenant_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, automation
AS $$
BEGIN
  IF p_batch_size NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid automation run batch size';
  END IF;
  IF p_worker_id IS NULL OR length(trim(p_worker_id)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'invalid automation worker id';
  END IF;
  RETURN QUERY
  UPDATE automation.runs AS run
  SET lease_owner = p_worker_id,
      lease_expires_at = now() + interval '5 minutes',
      attempt_count = run.attempt_count + 1
  WHERE run.id IN (
    SELECT candidate.id
    FROM automation.runs AS candidate
    WHERE candidate.status IN ('RUNNING', 'WAITING', 'WAITING_APPROVAL')
      AND (candidate.next_step_at IS NULL OR candidate.next_step_at <= now())
      AND (candidate.lease_expires_at IS NULL OR candidate.lease_expires_at <= now())
    ORDER BY candidate.next_step_at NULLS FIRST, candidate.created_at
    LIMIT p_batch_size
    FOR UPDATE SKIP LOCKED
  )
  RETURNING run.id, run.tenant_id;
END;
$$;
REVOKE ALL ON FUNCTION automation.claim_due_runs(text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION automation.claim_due_runs(text, integer) TO platform_app;

GRANT SELECT, INSERT, UPDATE ON
  automation.automations,
  automation.runs
TO platform_app;
GRANT SELECT, INSERT ON
  automation.versions,
  automation.run_steps
TO platform_app;
REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA automation FROM platform_app;

-- Usage metering reuses the automation.run meter defined in 0036
-- (dimensions trigger_type/outcome/version); the worker records one unit per
-- created run in the run-creation transaction.

-- Permission catalog and role templates already define automation.* (0002).
-- Backfill into instantiated system roles; custom roles untouched.
INSERT INTO identity.role_permissions (tenant_id, role_id, permission_code)
SELECT role.tenant_id, role.id, template_permission.permission_code
FROM identity.roles role
JOIN identity.role_template_permissions template_permission
  ON template_permission.template_code = role.code
WHERE role.is_system = true
  AND template_permission.permission_code LIKE 'automation.%'
ON CONFLICT DO NOTHING;

COMMIT;
