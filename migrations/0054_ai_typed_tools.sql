BEGIN;
-- AI typed-tool platform (workstream 8, first increment).
--
-- The tool catalog itself is code (@platform/ai-tools): versioned, allowlisted,
-- each tool mapped to exactly one canonical command. This migration adds only
-- what must be tenant data:
--   1. ai.tool_grants — which exact tool versions a tenant has granted to its
--      AI service identity. No grant row (or a disabled one) means the tool
--      cannot execute for that tenant: fail closed, least privilege per tool.
--      Grants are changed only through the canonical ai.tool_grant.set
--      command (ai.tools.manage, HIGH, second-person approval).
--   2. The ai.tool.call usage meter recorded per executed/parked/dry-run call.
--
-- Execution evidence reuses the existing ledgers: command tools write audit +
-- outbox + idempotency through CommandExecutor, HIGH tools park in
-- policy.approval_requests, read tools write an audit row, and every call
-- writes platform.usage_records. No parallel execution-evidence table.
--
-- Permissions ai.tools.read / ai.tools.manage / ai.operators.run already exist
-- in the 0002 catalog and role templates; this migration only backfills
-- instantiated system roles.

CREATE SCHEMA IF NOT EXISTS ai;
GRANT USAGE ON SCHEMA ai TO platform_app;

CREATE TABLE ai.tool_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  tool_id text NOT NULL
    CHECK (tool_id ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' AND length(tool_id) <= 160),
  -- Grants bind an exact tool version: a new tool version is not granted
  -- until a tenant admin grants it, so schema changes never widen access
  -- silently.
  tool_version integer NOT NULL CHECK (tool_version >= 1),
  enabled boolean NOT NULL DEFAULT false,
  granted_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, tool_id, tool_version)
);
CREATE INDEX ai_tool_grants_enabled_idx
  ON ai.tool_grants (tenant_id, enabled, tool_id);
CREATE TRIGGER ai_tool_grants_touch_updated_at
  BEFORE UPDATE ON ai.tool_grants
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

ALTER TABLE ai.tool_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.tool_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai.tool_grants
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

GRANT SELECT, INSERT, UPDATE ON ai.tool_grants TO platform_app;
REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA ai FROM platform_app;

INSERT INTO platform.meter_definitions (
  meter_key, version, description, unit, aggregation_behavior, source_of_truth,
  retry_creates_unit, may_be_billable, provider_cost_applies, allowed_dimensions
) VALUES (
  'ai.tool.call', 1,
  'One AI typed-tool call that completed, parked for approval, or dry-ran. Idempotent replays and denied/invalid proposals do not create a unit.',
  'call', 'SUM', 'ai_tool_execution', false, false, false,
  ARRAY['tool_id', 'tool_version', 'outcome', 'risk', 'kind']
)
ON CONFLICT (meter_key, version) DO NOTHING;

INSERT INTO identity.role_permissions (tenant_id, role_id, permission_code)
SELECT role.tenant_id, role.id, template_permission.permission_code
FROM identity.roles role
JOIN identity.role_template_permissions template_permission
  ON template_permission.template_code = role.code
WHERE role.is_system = true
  AND template_permission.permission_code IN
    ('ai.tools.read', 'ai.tools.manage', 'ai.operators.run', 'ai.operators.read')
ON CONFLICT DO NOTHING;

COMMIT;
