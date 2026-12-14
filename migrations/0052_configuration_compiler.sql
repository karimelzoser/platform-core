BEGIN;
-- Configuration compiler foundation (workstream 5, first increment):
-- versioned blueprints and tenant configuration bundles over an allowlist of
-- typed configuration kinds (business profile, organization profile,
-- automation drafts). Items are validated/compiled by the API compiler into
-- a canonical-command plan; applying a bundle only ever calls those owning
-- domain commands (RBAC/OPA/approval/idempotency/audit/outbox), never writes
-- domain tables directly. Bundle apply is HIGH risk and digest-bound.
-- Rollback is a new bundle version re-applying a previous bundle's plan;
-- history rows are never rewritten or deleted.
-- See docs/CONFIGURATION_COMPILER.md.

CREATE SCHEMA IF NOT EXISTS configuration;
GRANT USAGE ON SCHEMA configuration TO platform_app;

-- A blueprint is a reusable, versioned template of typed configuration
-- items. Changing a blueprint never mutates bundles already created from it:
-- a bundle copies the items and records the blueprint version it came from.
CREATE TABLE configuration.blueprints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 240),
  description text CHECK (description IS NULL OR length(description) <= 2000),
  version integer NOT NULL CHECK (version >= 1),
  status text NOT NULL DEFAULT 'APPROVED'
    CHECK (status IN ('DRAFT', 'APPROVED', 'DEPRECATED')),
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  items_digest text NOT NULL CHECK (items_digest ~ '^[0-9a-f]{64}$'),
  validation jsonb NOT NULL DEFAULT '{"errors":[],"warnings":[]}'::jsonb,
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name, version)
);
CREATE INDEX configuration_blueprints_list_idx
  ON configuration.blueprints (tenant_id, name, version DESC);
CREATE TRIGGER blueprints_touch_updated_at
  BEFORE UPDATE ON configuration.blueprints
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- One immutable bundle version. Items, compiled plan and digest are frozen
-- at creation (guard trigger below); only status/apply evidence moves.
-- VALIDATED = compiled clean and applicable; DRAFT = saved with validation
-- errors and not applicable; APPLIED = the version currently in force (at
-- most one per tenant); SUPERSEDED = was applied, replaced by a newer
-- version; FAILED = an apply attempt stopped part-way (steps that already
-- ran through their canonical commands stay applied and are recorded in
-- apply_attempts; re-applying replays finished steps idempotently).
CREATE TABLE configuration.bundles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 240),
  version integer NOT NULL CHECK (version >= 1),
  status text NOT NULL
    CHECK (status IN ('DRAFT', 'VALIDATED', 'APPLIED', 'SUPERSEDED', 'FAILED')),
  source_blueprint_id uuid,
  source_blueprint_version integer CHECK (source_blueprint_version IS NULL OR source_blueprint_version >= 1),
  -- Rollback lineage: the earlier bundle whose plan this version re-applies.
  parent_bundle_id uuid,
  compiler_version integer NOT NULL CHECK (compiler_version >= 1),
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  compiled_plan jsonb NOT NULL CHECK (jsonb_typeof(compiled_plan) = 'array'),
  plan_digest text NOT NULL CHECK (plan_digest ~ '^[0-9a-f]{64}$'),
  validation jsonb NOT NULL DEFAULT '{"errors":[],"warnings":[]}'::jsonb,
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  applied_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  applied_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, version),
  FOREIGN KEY (tenant_id, source_blueprint_id)
    REFERENCES configuration.blueprints(tenant_id, id) ON DELETE SET NULL (source_blueprint_id),
  FOREIGN KEY (tenant_id, parent_bundle_id)
    REFERENCES configuration.bundles(tenant_id, id) ON DELETE SET NULL (parent_bundle_id),
  CHECK ((status IN ('APPLIED', 'SUPERSEDED')) = (applied_at IS NOT NULL)),
  CHECK (source_blueprint_id IS NULL OR source_blueprint_version IS NOT NULL)
);
CREATE UNIQUE INDEX configuration_one_applied_bundle_idx
  ON configuration.bundles (tenant_id)
  WHERE status = 'APPLIED';
CREATE INDEX configuration_bundles_list_idx
  ON configuration.bundles (tenant_id, version DESC);
CREATE TRIGGER bundles_touch_updated_at
  BEFORE UPDATE ON configuration.bundles
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- Frozen identity: what was reviewed/approved is what applies. A changed
-- configuration is a new bundle version, never an edit in place.
CREATE OR REPLACE FUNCTION configuration.prevent_bundle_identity_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.name IS DISTINCT FROM OLD.name
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.compiler_version IS DISTINCT FROM OLD.compiler_version
     OR NEW.items IS DISTINCT FROM OLD.items
     OR NEW.compiled_plan IS DISTINCT FROM OLD.compiled_plan
     OR NEW.plan_digest IS DISTINCT FROM OLD.plan_digest
     OR NEW.source_blueprint_id IS DISTINCT FROM OLD.source_blueprint_id
     OR NEW.parent_bundle_id IS DISTINCT FROM OLD.parent_bundle_id THEN
    RAISE EXCEPTION 'Configuration bundle versions are immutable; create a new version';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER configuration_bundles_immutable_identity
  BEFORE UPDATE ON configuration.bundles
  FOR EACH ROW EXECUTE FUNCTION configuration.prevent_bundle_identity_mutation();

CREATE OR REPLACE FUNCTION configuration.prevent_blueprint_identity_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.name IS DISTINCT FROM OLD.name
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.items IS DISTINCT FROM OLD.items
     OR NEW.items_digest IS DISTINCT FROM OLD.items_digest THEN
    RAISE EXCEPTION 'Configuration blueprint versions are immutable; create a new version';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER configuration_blueprints_immutable_identity
  BEFORE UPDATE ON configuration.blueprints
  FOR EACH ROW EXECUTE FUNCTION configuration.prevent_blueprint_identity_mutation();

-- Append-only apply evidence: one row per apply attempt with per-step
-- outcomes, so a partial failure is truthful history, not a silent state.
CREATE TABLE configuration.apply_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  bundle_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('APPLIED', 'FAILED')),
  steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array'),
  actor_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  correlation_id text CHECK (correlation_id IS NULL OR length(correlation_id) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, bundle_id)
    REFERENCES configuration.bundles(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX configuration_apply_attempts_bundle_idx
  ON configuration.apply_attempts (tenant_id, bundle_id, created_at DESC);

CREATE OR REPLACE FUNCTION configuration.prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Configuration apply evidence is append-only';
END;
$$;
CREATE TRIGGER configuration_apply_attempts_append_only
  BEFORE UPDATE OR DELETE ON configuration.apply_attempts
  FOR EACH ROW EXECUTE FUNCTION configuration.prevent_append_only_mutation();

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'configuration.blueprints', 'configuration.bundles',
    'configuration.apply_attempts'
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

GRANT SELECT, INSERT, UPDATE ON
  configuration.blueprints,
  configuration.bundles
TO platform_app;
GRANT SELECT, INSERT ON configuration.apply_attempts TO platform_app;
REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA configuration FROM platform_app;

-- Permission catalog: read/manage are ordinary configuration work; apply is
-- HIGH and always approval-gated by the command executor.
INSERT INTO identity.permissions (code, category, description, default_risk) VALUES
  ('configuration.read',   'configuration', 'View setup versions and blueprints',        'LOW'),
  ('configuration.manage', 'configuration', 'Create setup versions and blueprints',      'MEDIUM'),
  ('configuration.apply',  'configuration', 'Apply or roll back a setup version',        'HIGH')
ON CONFLICT (code) DO NOTHING;

-- Role templates: owner/admin get all three; manager may prepare but not
-- apply (mirrors automation.workflows.publish); viewer reads.
INSERT INTO identity.role_template_permissions (template_code, permission_code)
SELECT template_code, permission_code
FROM (VALUES
  ('owner', 'configuration.read'),
  ('owner', 'configuration.manage'),
  ('owner', 'configuration.apply'),
  ('admin', 'configuration.read'),
  ('admin', 'configuration.manage'),
  ('admin', 'configuration.apply'),
  ('manager', 'configuration.read'),
  ('manager', 'configuration.manage'),
  ('viewer', 'configuration.read')
) AS grants(template_code, permission_code)
ON CONFLICT DO NOTHING;

-- Backfill into instantiated system roles from the templates; custom roles
-- are untouched.
INSERT INTO identity.role_permissions (tenant_id, role_id, permission_code)
SELECT role.tenant_id, role.id, template_permission.permission_code
FROM identity.roles role
JOIN identity.role_template_permissions template_permission
  ON template_permission.template_code = role.code
WHERE role.is_system = true
  AND template_permission.permission_code LIKE 'configuration.%'
ON CONFLICT DO NOTHING;

COMMIT;
