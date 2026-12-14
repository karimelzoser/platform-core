BEGIN;
-- AI operators (workstream 11, first increment).
--
-- Operator definitions are code (@platform/ai-tools/operators): the ten
-- operators, their allowed tool sets (a strict subset of the ai-tools catalog
-- plus knowledge search), knowledge scope, caps and handover triggers. This
-- migration adds only tenant data:
--   1. ai.operator_configs — per-tenant mode (OFF/SUGGEST/APPROVE_EACH/
--      AUTO_WITHIN_POLICY), per-operator kill switch and narrowed caps.
--      No config row means OFF (fail closed). Mode/config changes go through
--      the canonical ai.operator.configure command (ai.operators.manage,
--      HIGH, second-person approval).
--   2. ai.operator_tool_grants — the tenant-granted subset of an operator's
--      allowed tools. No rows for a configured operator means the full
--      definition set; rows narrow it. A grant outside the definition set is
--      rejected by the API before it can be written.
--   3. ai.operator_knowledge_collections — collections an operator may
--      search; no rows means every collection inside its knowledge scope.
--   4. ai.operator_tenant_controls — tenant-wide kill switch (one row per
--      tenant). Turning it ON is immediate (MEDIUM command: stopping AI must
--      never wait for approval); turning it OFF is HIGH.
--   5. ai.operator_runs — run evidence: mode, outcome, provider/model (fake
--      labelled), cost/tokens, handover reason, and a bounded trace jsonb
--      (proposals, decisions, results, citations). Raw prompts are not
--      stored; only a SHA-256 input hash and a bounded excerpt.
--   6. The ai.operator.run usage meter.
--
-- Every table is tenant-owned with FORCE RLS. The runtime role cannot DELETE
-- configs or run evidence, so operator history cannot be erased quietly.
-- Permissions ai.operators.read/run/manage already exist in the 0002 catalog
-- and role templates; this migration only backfills instantiated system roles.

CREATE SCHEMA IF NOT EXISTS ai;
GRANT USAGE ON SCHEMA ai TO platform_app;

CREATE TABLE ai.operator_configs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  operator_id text NOT NULL
    CHECK (operator_id ~ '^[a-z][a-z0-9-]{0,63}$'),
  operator_version integer NOT NULL DEFAULT 1 CHECK (operator_version >= 1),
  mode text NOT NULL DEFAULT 'OFF'
    CHECK (mode IN ('OFF', 'SUGGEST', 'APPROVE_EACH', 'AUTO_WITHIN_POLICY')),
  kill_switch boolean NOT NULL DEFAULT false,
  daily_run_cap integer NOT NULL CHECK (daily_run_cap BETWEEN 1 AND 100000),
  hourly_run_cap integer NOT NULL CHECK (hourly_run_cap BETWEEN 1 AND 100000),
  daily_cost_cap_minor bigint NOT NULL CHECK (daily_cost_cap_minor >= 0),
  cap_currency text NOT NULL CHECK (cap_currency ~ '^[A-Z]{3}$'),
  max_proposals_per_run integer NOT NULL CHECK (max_proposals_per_run BETWEEN 1 AND 10),
  max_output_tokens integer NOT NULL CHECK (max_output_tokens BETWEEN 1 AND 8192),
  configured_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, operator_id)
);
CREATE TRIGGER ai_operator_configs_touch_updated_at
  BEFORE UPDATE ON ai.operator_configs
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE ai.operator_tool_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  operator_id text NOT NULL
    CHECK (operator_id ~ '^[a-z][a-z0-9-]{0,63}$'),
  tool_id text NOT NULL
    CHECK (tool_id ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' AND length(tool_id) <= 160),
  tool_version integer NOT NULL CHECK (tool_version >= 1),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, operator_id, tool_id, tool_version),
  FOREIGN KEY (tenant_id, operator_id)
    REFERENCES ai.operator_configs (tenant_id, operator_id)
);
CREATE TRIGGER ai_operator_tool_grants_touch_updated_at
  BEFORE UPDATE ON ai.operator_tool_grants
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE ai.operator_knowledge_collections (
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  operator_id text NOT NULL
    CHECK (operator_id ~ '^[a-z][a-z0-9-]{0,63}$'),
  collection_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, operator_id, collection_id),
  FOREIGN KEY (tenant_id, operator_id)
    REFERENCES ai.operator_configs (tenant_id, operator_id),
  FOREIGN KEY (tenant_id, collection_id)
    REFERENCES knowledge.collections (tenant_id, id)
);

CREATE TABLE ai.operator_tenant_controls (
  tenant_id uuid PRIMARY KEY REFERENCES identity.organizations(id),
  kill_switch boolean NOT NULL DEFAULT false,
  updated_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER ai_operator_tenant_controls_touch_updated_at
  BEFORE UPDATE ON ai.operator_tenant_controls
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE ai.operator_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  operator_id text NOT NULL
    CHECK (operator_id ~ '^[a-z][a-z0-9-]{0,63}$'),
  operator_version integer NOT NULL DEFAULT 1 CHECK (operator_version >= 1),
  mode text NOT NULL
    CHECK (mode IN ('OFF', 'SUGGEST', 'APPROVE_EACH', 'AUTO_WITHIN_POLICY')),
  status text NOT NULL
    CHECK (status IN (
      'suggested', 'awaiting_approval', 'executed', 'completed_no_action',
      'handed_over', 'blocked', 'failed'
    )),
  -- Evidence, not content: hash + bounded excerpt, never the raw prompt.
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  input_excerpt text CHECK (input_excerpt IS NULL OR length(input_excerpt) <= 500),
  answer_excerpt text CHECK (answer_excerpt IS NULL OR length(answer_excerpt) <= 2000),
  provider text CHECK (provider IS NULL OR length(provider) <= 80),
  model_id text CHECK (model_id IS NULL OR length(model_id) <= 160),
  -- The deterministic fake provider is labelled in evidence and refused in
  -- production by the API; it is never provider proof.
  provider_fake boolean NOT NULL DEFAULT false,
  input_tokens integer CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens integer CHECK (output_tokens IS NULL OR output_tokens >= 0),
  estimated_cost_minor bigint CHECK (estimated_cost_minor IS NULL OR estimated_cost_minor >= 0),
  cost_currency text CHECK (cost_currency IS NULL OR cost_currency ~ '^[A-Z]{3}$'),
  handover_reason text
    CHECK (handover_reason IS NULL OR handover_reason IN (
      'customer_requests_human', 'knowledge_refused', 'injection_suspected',
      'high_risk_proposal', 'budget_or_rate_cap', 'tool_not_allowed',
      'provider_unavailable', 'low_confidence', 'operator_off', 'kill_switch'
    )),
  approval_id uuid,
  -- Bounded trace: proposals, decisions, results and citations as plain data.
  trace jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(trace) = 'object' AND length(trace::text) <= 65536),
  correlation_id text NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 200),
  actor_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (tenant_id, id),
  CHECK ((status = 'handed_over') = (handover_reason IS NOT NULL)
      OR status IN ('blocked', 'failed'))
);
CREATE INDEX ai_operator_runs_tenant_operator_idx
  ON ai.operator_runs (tenant_id, operator_id, created_at DESC);
CREATE INDEX ai_operator_runs_tenant_created_idx
  ON ai.operator_runs (tenant_id, created_at DESC);

ALTER TABLE ai.operator_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.operator_configs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai.operator_configs
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE ai.operator_tool_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.operator_tool_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai.operator_tool_grants
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE ai.operator_knowledge_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.operator_knowledge_collections FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai.operator_knowledge_collections
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE ai.operator_tenant_controls ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.operator_tenant_controls FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai.operator_tenant_controls
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE ai.operator_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.operator_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai.operator_runs
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

-- Tool-grant and knowledge-collection rows are replaced inside the configure
-- command transaction; configs, controls and run evidence are never deleted
-- by the runtime role.
GRANT SELECT, INSERT, UPDATE ON ai.operator_configs TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai.operator_tool_grants TO platform_app;
GRANT SELECT, INSERT, DELETE ON ai.operator_knowledge_collections TO platform_app;
GRANT SELECT, INSERT, UPDATE ON ai.operator_tenant_controls TO platform_app;
GRANT SELECT, INSERT, UPDATE ON ai.operator_runs TO platform_app;
REVOKE DELETE, TRUNCATE ON ai.operator_configs, ai.operator_tenant_controls,
  ai.operator_runs FROM platform_app;

INSERT INTO platform.meter_definitions (
  meter_key, version, description, unit, aggregation_behavior, source_of_truth,
  retry_creates_unit, may_be_billable, provider_cost_applies, allowed_dimensions
) VALUES (
  'ai.operator.run', 1,
  'One AI operator run that reached a recorded outcome (suggested, awaiting approval, executed, handed over, blocked or failed).',
  'run', 'SUM', 'ai_operator_runtime', false, false, false,
  ARRAY['operator_id', 'mode', 'status', 'provider_fake']
)
ON CONFLICT (meter_key, version) DO NOTHING;

INSERT INTO identity.role_permissions (tenant_id, role_id, permission_code)
SELECT role.tenant_id, role.id, template_permission.permission_code
FROM identity.roles role
JOIN identity.role_template_permissions template_permission
  ON template_permission.template_code = role.code
WHERE role.is_system = true
  AND template_permission.permission_code IN
    ('ai.operators.read', 'ai.operators.run', 'ai.operators.manage')
ON CONFLICT DO NOTHING;

COMMIT;
