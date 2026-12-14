BEGIN;
-- Campaigns: consent-aware, immutable-audience campaign execution.
-- CRM owns customer/contact identity and communication preferences.
-- Messaging owns conversations/messages and outbound dispatch; Campaigns
-- only reserves deterministic recipients and links canonical message ids.
-- Development connector fixtures never count as production adapters.


CREATE SCHEMA IF NOT EXISTS campaigns;
GRANT USAGE ON SCHEMA campaigns TO platform_app;

-- Tenant-qualified keys needed for composite foreign keys from Campaigns.
-- id is already the primary key on both tables, so these cannot conflict.
ALTER TABLE messaging.templates
  ADD CONSTRAINT messaging_templates_tenant_id_id_key UNIQUE (tenant_id, id);
ALTER TABLE crm.contact_points
  ADD CONSTRAINT crm_contact_points_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE TABLE campaigns.audiences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  description text CHECK (description IS NULL OR length(description) <= 2000),
  segment_id uuid,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name),
  FOREIGN KEY (tenant_id, segment_id)
    REFERENCES crm.segments(tenant_id, id) ON DELETE SET NULL (segment_id)
);

CREATE TABLE campaigns.audience_members (
  tenant_id uuid NOT NULL,
  audience_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  source text NOT NULL DEFAULT 'MANUAL'
    CHECK (source IN ('MANUAL', 'SEGMENT', 'IMPORT', 'SYSTEM')),
  added_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, audience_id, customer_id),
  FOREIGN KEY (tenant_id, audience_id)
    REFERENCES campaigns.audiences(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, customer_id)
    REFERENCES crm.customers(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX campaigns_audience_members_customer_idx
  ON campaigns.audience_members (tenant_id, customer_id, audience_id);

-- Campaign-specific suppression on top of canonical CRM communication
-- preferences. A row suppresses one customer on one channel until expiry
-- (or indefinitely when expires_at is null) unless lifted.
CREATE TABLE campaigns.suppressions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  channel text NOT NULL
    CHECK (channel IN ('EMAIL', 'WHATSAPP', 'MESSENGER', 'INSTAGRAM')),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000),
  source text NOT NULL DEFAULT 'MANUAL'
    CHECK (source IN ('MANUAL', 'PROVIDER', 'BOUNCE', 'COMPLAINT', 'SYSTEM')),
  expires_at timestamptz,
  lifted_at timestamptz,
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id)
    REFERENCES crm.customers(tenant_id, id) ON DELETE CASCADE,
  CHECK (expires_at IS NULL OR expires_at > created_at)
);
CREATE UNIQUE INDEX campaigns_one_active_suppression_idx
  ON campaigns.suppressions (tenant_id, customer_id, channel)
  WHERE lifted_at IS NULL;

CREATE TABLE campaigns.campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  audience_id uuid NOT NULL,
  template_id uuid,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 240),
  channel text NOT NULL
    CHECK (channel IN ('EMAIL', 'WHATSAPP', 'MESSENGER', 'INSTAGRAM')),
  message_body text NOT NULL CHECK (length(trim(message_body)) BETWEEN 1 AND 20000),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN (
    'DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED'
  )),
  timezone text NOT NULL DEFAULT 'Africa/Cairo'
    CHECK (length(trim(timezone)) BETWEEN 1 AND 100),
  send_window_start time NOT NULL DEFAULT '09:00',
  send_window_end time NOT NULL DEFAULT '21:00',
  batch_size integer NOT NULL DEFAULT 100 CHECK (batch_size BETWEEN 1 AND 10000),
  rate_limit_per_minute integer NOT NULL DEFAULT 60
    CHECK (rate_limit_per_minute BETWEEN 1 AND 100000),
  attribution_window_hours integer NOT NULL DEFAULT 168
    CHECK (attribution_window_hours BETWEEN 1 AND 2160),
  cost_per_recipient_minor bigint NOT NULL DEFAULT 0
    CHECK (cost_per_recipient_minor >= 0),
  currency_code text NOT NULL DEFAULT 'EGP' CHECK (currency_code ~ '^[A-Z]{3}$'),
  scheduled_at timestamptz,
  launched_at timestamptz,
  paused_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, audience_id)
    REFERENCES campaigns.audiences(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, template_id)
    REFERENCES messaging.templates(tenant_id, id) ON DELETE SET NULL (template_id),
  CHECK (send_window_end > send_window_start),
  CHECK (status <> 'SCHEDULED' OR scheduled_at IS NOT NULL),
  CHECK (status NOT IN ('RUNNING', 'PAUSED', 'COMPLETED') OR launched_at IS NOT NULL),
  CHECK (status <> 'COMPLETED' OR completed_at IS NOT NULL),
  CHECK (status <> 'CANCELLED' OR cancelled_at IS NOT NULL)
);
CREATE INDEX campaigns_campaigns_status_idx
  ON campaigns.campaigns (tenant_id, status, scheduled_at, updated_at DESC);

-- One frozen audience snapshot per run. Recipients are materialized at
-- freeze time and their identity/consent snapshot never changes afterwards.
CREATE TABLE campaigns.runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  sequence integer NOT NULL CHECK (sequence > 0),
  status text NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN (
    'SCHEDULED', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED', 'FAILED'
  )),
  scheduled_at timestamptz NOT NULL,
  frozen_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  audience_snapshot_hash text NOT NULL
    CHECK (audience_snapshot_hash ~ '^[0-9a-f]{64}$'),
  total_recipients integer NOT NULL DEFAULT 0 CHECK (total_recipients >= 0),
  eligible_recipients integer NOT NULL DEFAULT 0 CHECK (eligible_recipients >= 0),
  suppressed_recipients integer NOT NULL DEFAULT 0 CHECK (suppressed_recipients >= 0),
  temporal_workflow_id text NOT NULL CHECK (length(temporal_workflow_id) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, campaign_id, sequence),
  UNIQUE (tenant_id, temporal_workflow_id),
  FOREIGN KEY (tenant_id, campaign_id)
    REFERENCES campaigns.campaigns(tenant_id, id) ON DELETE RESTRICT,
  CHECK (eligible_recipients + suppressed_recipients <= total_recipients),
  CHECK (status NOT IN ('RUNNING', 'PAUSED') OR started_at IS NOT NULL),
  CHECK (status NOT IN ('COMPLETED', 'CANCELLED', 'FAILED') OR finished_at IS NOT NULL)
);
CREATE UNIQUE INDEX campaigns_one_open_run_idx
  ON campaigns.runs (tenant_id, campaign_id)
  WHERE status IN ('SCHEDULED', 'RUNNING', 'PAUSED');
CREATE INDEX campaigns_runs_due_idx
  ON campaigns.runs (tenant_id, status, scheduled_at);

CREATE TABLE campaigns.recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  run_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  contact_point_id uuid,
  conversation_id uuid,
  channel text NOT NULL
    CHECK (channel IN ('EMAIL', 'WHATSAPP', 'MESSENGER', 'INSTAGRAM')),
  recipient_key text NOT NULL CHECK (recipient_key ~ '^[0-9a-f]{64}$'),
  consent_status_snapshot text NOT NULL
    CHECK (consent_status_snapshot IN ('OPTED_IN', 'OPTED_OUT', 'UNKNOWN')),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN (
    'PENDING', 'RESERVED', 'QUEUED', 'SENT', 'DELIVERED', 'READ',
    'FAILED', 'SUPPRESSED', 'SKIPPED', 'CANCELLED'
  )),
  suppression_code text CHECK (
    suppression_code IS NULL OR suppression_code ~ '^[A-Z][A-Z0-9_]{1,63}$'
  ),
  batch_number integer NOT NULL DEFAULT 1 CHECK (batch_number > 0),
  message_id uuid,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  reserved_at timestamptz,
  queued_at timestamptz,
  sent_at timestamptz,
  delivered_at timestamptz,
  read_at timestamptz,
  failed_at timestamptz,
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 4000),
  provider_cost_minor bigint CHECK (
    provider_cost_minor IS NULL OR provider_cost_minor >= 0
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id, customer_id),
  UNIQUE (tenant_id, run_id, recipient_key),
  UNIQUE (tenant_id, message_id),
  FOREIGN KEY (tenant_id, run_id)
    REFERENCES campaigns.runs(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, campaign_id)
    REFERENCES campaigns.campaigns(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, customer_id)
    REFERENCES crm.customers(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, contact_point_id)
    REFERENCES crm.contact_points(tenant_id, id) ON DELETE SET NULL (contact_point_id),
  FOREIGN KEY (tenant_id, conversation_id)
    REFERENCES messaging.conversations(tenant_id, id) ON DELETE SET NULL (conversation_id),
  FOREIGN KEY (tenant_id, message_id)
    REFERENCES messaging.messages(tenant_id, id) ON DELETE SET NULL (message_id),
  CHECK (status NOT IN ('SUPPRESSED', 'SKIPPED') OR suppression_code IS NOT NULL),
  CHECK (status NOT IN ('QUEUED', 'SENT', 'DELIVERED', 'READ') OR message_id IS NOT NULL),
  CHECK (status <> 'QUEUED' OR queued_at IS NOT NULL),
  CHECK (status <> 'SENT' OR sent_at IS NOT NULL),
  CHECK (status <> 'DELIVERED' OR delivered_at IS NOT NULL),
  CHECK (status <> 'READ' OR read_at IS NOT NULL),
  CHECK (status <> 'FAILED' OR failed_at IS NOT NULL)
);
CREATE INDEX campaigns_recipients_dispatch_idx
  ON campaigns.recipients (tenant_id, run_id, status, batch_number, created_at, id);
CREATE INDEX campaigns_recipients_customer_idx
  ON campaigns.recipients (tenant_id, customer_id, created_at DESC);

-- Append-only delivery/read/failure receipts. Provider receipts are
-- deduplicated by provider_event_id when the provider supplies one.
CREATE TABLE campaigns.recipient_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  recipient_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN (
    'QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'BOUNCED',
    'CLICKED', 'SUPPRESSED', 'SKIPPED', 'CANCELLED'
  )),
  provider_event_id text CHECK (
    provider_event_id IS NULL OR length(trim(provider_event_id)) BETWEEN 1 AND 300
  ),
  data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object'),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE NULLS NOT DISTINCT (tenant_id, provider_event_id),
  FOREIGN KEY (tenant_id, recipient_id)
    REFERENCES campaigns.recipients(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX campaigns_recipient_events_recipient_idx
  ON campaigns.recipient_events (tenant_id, recipient_id, occurred_at, id);

CREATE TABLE campaigns.attributions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  run_id uuid NOT NULL,
  recipient_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  order_id uuid NOT NULL,
  attribution_model text NOT NULL DEFAULT 'LAST_TOUCH'
    CHECK (attribution_model IN ('LAST_TOUCH', 'FIRST_TOUCH')),
  attributed_value_minor bigint NOT NULL CHECK (attributed_value_minor >= 0),
  currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  attributed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, order_id),
  FOREIGN KEY (tenant_id, campaign_id)
    REFERENCES campaigns.campaigns(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, run_id)
    REFERENCES campaigns.runs(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, recipient_id)
    REFERENCES campaigns.recipients(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, customer_id)
    REFERENCES crm.customers(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, order_id)
    REFERENCES commerce.orders(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX campaigns_attributions_campaign_idx
  ON campaigns.attributions (tenant_id, campaign_id, attributed_at DESC);

CREATE TABLE campaigns.timeline (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  run_id uuid,
  event_type text NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9_.-]{2,127}$'),
  actor_type text NOT NULL DEFAULT 'SYSTEM'
    CHECK (actor_type IN ('USER', 'AI', 'SYSTEM', 'SERVICE', 'INTEGRATION')),
  actor_id uuid,
  data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object'),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, campaign_id)
    REFERENCES campaigns.campaigns(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, run_id)
    REFERENCES campaigns.runs(tenant_id, id) ON DELETE SET NULL (run_id)
);
CREATE INDEX campaigns_timeline_campaign_idx
  ON campaigns.timeline (tenant_id, campaign_id, occurred_at, id);

CREATE TRIGGER campaigns_audiences_touch_updated_at
  BEFORE UPDATE ON campaigns.audiences
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();
CREATE TRIGGER campaigns_suppressions_touch_updated_at
  BEFORE UPDATE ON campaigns.suppressions
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();
CREATE TRIGGER campaigns_campaigns_touch_updated_at
  BEFORE UPDATE ON campaigns.campaigns
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();
CREATE TRIGGER campaigns_runs_touch_updated_at
  BEFORE UPDATE ON campaigns.runs
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();
CREATE TRIGGER campaigns_recipients_touch_updated_at
  BEFORE UPDATE ON campaigns.recipients
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- Frozen recipient identity: who was snapshotted, on which channel, with
-- which consent decision, can never be rewritten. Only delivery lifecycle
-- columns may move, and terminal recipients cannot move at all.
CREATE OR REPLACE FUNCTION campaigns.guard_recipient_snapshot()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Campaign recipient snapshots are immutable';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
     OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
     OR NEW.channel IS DISTINCT FROM OLD.channel
     OR NEW.recipient_key IS DISTINCT FROM OLD.recipient_key
     OR NEW.consent_status_snapshot IS DISTINCT FROM OLD.consent_status_snapshot
     OR NEW.batch_number IS DISTINCT FROM OLD.batch_number THEN
    RAISE EXCEPTION 'Campaign recipient snapshot identity is immutable';
  END IF;
  IF OLD.status IN ('READ', 'SUPPRESSED', 'SKIPPED', 'CANCELLED')
     AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Terminal campaign recipient cannot change state';
  END IF;
  IF OLD.message_id IS NOT NULL
     AND NEW.message_id IS DISTINCT FROM OLD.message_id THEN
    RAISE EXCEPTION 'Campaign recipient message link is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER campaigns_recipients_snapshot_guard
  BEFORE UPDATE OR DELETE ON campaigns.recipients
  FOR EACH ROW EXECUTE FUNCTION campaigns.guard_recipient_snapshot();

-- A run's frozen snapshot facts cannot be rewritten after materialization.
CREATE OR REPLACE FUNCTION campaigns.guard_run_snapshot()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Campaign runs are immutable evidence';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
     OR NEW.sequence IS DISTINCT FROM OLD.sequence
     OR NEW.frozen_at IS DISTINCT FROM OLD.frozen_at
     OR NEW.audience_snapshot_hash IS DISTINCT FROM OLD.audience_snapshot_hash
     OR NEW.total_recipients IS DISTINCT FROM OLD.total_recipients
     OR NEW.eligible_recipients IS DISTINCT FROM OLD.eligible_recipients
     OR NEW.suppressed_recipients IS DISTINCT FROM OLD.suppressed_recipients
     OR NEW.temporal_workflow_id IS DISTINCT FROM OLD.temporal_workflow_id THEN
    RAISE EXCEPTION 'Campaign run snapshot is immutable';
  END IF;
  IF OLD.status IN ('COMPLETED', 'CANCELLED', 'FAILED')
     AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Terminal campaign run cannot change state';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER campaigns_runs_snapshot_guard
  BEFORE UPDATE OR DELETE ON campaigns.runs
  FOR EACH ROW EXECUTE FUNCTION campaigns.guard_run_snapshot();

CREATE OR REPLACE FUNCTION campaigns.prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Campaign evidence rows are append-only';
END;
$$;
CREATE TRIGGER campaigns_recipient_events_append_only
  BEFORE UPDATE OR DELETE ON campaigns.recipient_events
  FOR EACH ROW EXECUTE FUNCTION campaigns.prevent_append_only_mutation();
CREATE TRIGGER campaigns_timeline_append_only
  BEFORE UPDATE OR DELETE ON campaigns.timeline
  FOR EACH ROW EXECUTE FUNCTION campaigns.prevent_append_only_mutation();
CREATE TRIGGER campaigns_attributions_append_only
  BEFORE UPDATE OR DELETE ON campaigns.attributions
  FOR EACH ROW EXECUTE FUNCTION campaigns.prevent_append_only_mutation();

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'campaigns.audiences', 'campaigns.audience_members',
    'campaigns.suppressions', 'campaigns.campaigns', 'campaigns.runs',
    'campaigns.recipients', 'campaigns.recipient_events',
    'campaigns.attributions', 'campaigns.timeline'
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

GRANT SELECT, INSERT, UPDATE, DELETE ON
  campaigns.audiences,
  campaigns.audience_members,
  campaigns.suppressions,
  campaigns.campaigns
TO platform_app;
GRANT SELECT, INSERT, UPDATE ON
  campaigns.runs,
  campaigns.recipients
TO platform_app;
GRANT SELECT, INSERT ON
  campaigns.recipient_events,
  campaigns.attributions,
  campaigns.timeline
TO platform_app;
REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA campaigns FROM platform_app;
GRANT DELETE ON
  campaigns.audiences,
  campaigns.audience_members,
  campaigns.suppressions,
  campaigns.campaigns
TO platform_app;

-- Canonical usage meters for campaign execution. Provider-accepted message
-- metering stays with Messaging (messaging.provider_message.accepted);
-- Campaigns meters the recipients it queues, never the provider send twice.
INSERT INTO platform.meter_definitions (
  meter_key, version, description, unit, aggregation_behavior, source_of_truth,
  retry_creates_unit, may_be_billable, provider_cost_applies, allowed_dimensions
) VALUES
(
  'campaigns.recipient.queued', 1,
  'A frozen campaign recipient queued through canonical Messaging dispatch.',
  'recipient', 'SUM', 'campaigns.recipients', false, true, true,
  ARRAY['channel', 'outcome']
),
(
  'campaigns.run.launched', 1,
  'One approved campaign run launch identity.',
  'run', 'COUNT', 'campaigns.runs', false, false, false,
  ARRAY['channel', 'outcome']
)
ON CONFLICT (meter_key, version) DO NOTHING;

-- Permission catalog already defines campaigns.* (0002). Backfill into
-- instantiated system roles from canonical templates; custom roles untouched.
INSERT INTO identity.role_permissions (tenant_id, role_id, permission_code)
SELECT role.tenant_id, role.id, template_permission.permission_code
FROM identity.roles role
JOIN identity.role_template_permissions template_permission
  ON template_permission.template_code = role.code
WHERE role.is_system = true
  AND template_permission.permission_code LIKE 'campaigns.%'
ON CONFLICT DO NOTHING;

COMMIT;
