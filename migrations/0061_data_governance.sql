BEGIN;
-- Data Governance foundation (workstream 17, first increment).
--
--   1. governance.retention_policies — one row per tenant per data
--      class. No row (or enabled = false) means keep forever: nothing
--      is purged by default. Floors are enforced here as CHECKs as
--      well as in @platform/governance, so a policy below the floor
--      cannot exist even if application validation is bypassed.
--   2. governance.export_jobs — a generated customer-data export.
--      The payload lives only here, is downloaded through the
--      authenticated API, and expires (payload nulled, status
--      'expired'). There is no public link.
--   3. governance.erasure_records — content-free tombstone of a
--      completed customer erasure: counts only, never the erased
--      values. One per customer; erasure is idempotent.
--   4. governance.purge_runs — counts-only record of each retention
--      purge batch.
--
-- The runtime role cannot DELETE governance records. Retention purge
-- is the one cross-tenant delete path and runs through the narrow
-- SECURITY DEFINER function below, which re-checks enabled policies
-- and floors in SQL; the runtime role itself still cannot delete
-- messages, audit rows, usage, runs, deliveries or invoices.

CREATE SCHEMA IF NOT EXISTS governance;
GRANT USAGE ON SCHEMA governance TO platform_app;

CREATE TABLE governance.retention_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  data_class text NOT NULL CHECK (data_class IN (
    'messages', 'audit', 'usage', 'operator_runs',
    'webhook_deliveries', 'exports', 'invoices'
  )),
  enabled boolean NOT NULL DEFAULT false,
  retain_days integer,
  updated_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, data_class),
  CHECK (NOT enabled OR retain_days IS NOT NULL),
  CHECK (retain_days IS NULL OR retain_days BETWEEN 1 AND 36500),
  -- Floors: audit/usage are evidence (1 year), invoices are financial
  -- records (7 years). Mirrors RETENTION_CLASSES in @platform/governance.
  CHECK (retain_days IS NULL OR retain_days >= CASE data_class
    WHEN 'audit' THEN 365
    WHEN 'usage' THEN 365
    WHEN 'invoices' THEN 2555
    WHEN 'exports' THEN 1
    ELSE 30
  END)
);
CREATE TRIGGER governance_retention_policies_touch_updated_at
  BEFORE UPDATE ON governance.retention_policies
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE governance.export_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  customer_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'expired')),
  -- The export document. Nulled on expiry; never served publicly.
  payload jsonb,
  counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  truncated_sections text[] NOT NULL DEFAULT '{}',
  expires_at timestamptz NOT NULL,
  download_count integer NOT NULL DEFAULT 0 CHECK (download_count >= 0),
  last_downloaded_at timestamptz,
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id)
    REFERENCES crm.customers (tenant_id, id),
  CHECK ((status = 'expired') = (payload IS NULL)),
  CHECK (expires_at > created_at)
);
CREATE INDEX governance_export_jobs_customer_idx
  ON governance.export_jobs (tenant_id, customer_id, created_at DESC, id DESC);
CREATE INDEX governance_export_jobs_expiry_idx
  ON governance.export_jobs (expires_at) WHERE status = 'ready';
CREATE TRIGGER governance_export_jobs_touch_updated_at
  BEFORE UPDATE ON governance.export_jobs
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE governance.erasure_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  customer_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'completed' CHECK (status = 'completed'),
  -- Counts per anonymised area only. Erased values are never copied here.
  counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, customer_id),
  FOREIGN KEY (tenant_id, customer_id)
    REFERENCES crm.customers (tenant_id, id)
);
CREATE INDEX governance_erasure_records_list_idx
  ON governance.erasure_records (tenant_id, created_at DESC, id DESC);

CREATE TABLE governance.purge_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  data_class text NOT NULL CHECK (data_class IN (
    'messages', 'audit', 'usage', 'operator_runs',
    'webhook_deliveries', 'exports', 'invoices'
  )),
  cutoff_at timestamptz NOT NULL,
  deleted_count integer NOT NULL CHECK (deleted_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX governance_purge_runs_list_idx
  ON governance.purge_runs (tenant_id, created_at DESC, id DESC);

ALTER TABLE governance.retention_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE governance.retention_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON governance.retention_policies
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE governance.export_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE governance.export_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON governance.export_jobs
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE governance.erasure_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE governance.erasure_records FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON governance.erasure_records
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE governance.purge_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE governance.purge_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON governance.purge_runs
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

-- Governance records are evidence: the runtime role never deletes
-- them (export expiry nulls the payload; the purge function below is
-- the only delete path, and only for expired export rows past a
-- tenant-enabled exports policy).
GRANT SELECT, INSERT, UPDATE ON governance.retention_policies TO platform_app;
GRANT SELECT, INSERT, UPDATE ON governance.export_jobs TO platform_app;
GRANT SELECT, INSERT ON governance.erasure_records TO platform_app;
GRANT SELECT, INSERT ON governance.purge_runs TO platform_app;
REVOKE DELETE, TRUNCATE ON governance.retention_policies,
  governance.export_jobs, governance.erasure_records, governance.purge_runs
  FROM platform_app;

INSERT INTO identity.permissions (code, category, description, default_risk)
VALUES
  ('governance.read', 'governance',
   'View data inventory, retention policies and consent state', 'LOW'),
  ('governance.manage', 'governance',
   'Change retention policies and run data-governance actions', 'HIGH')
ON CONFLICT (code) DO UPDATE SET
  category = EXCLUDED.category,
  description = EXCLUDED.description,
  default_risk = EXCLUDED.default_risk;

-- Owner and admin manage governance; manager may read it. Customer
-- export/erasure keep using the existing crm.customers.export /
-- crm.customers.delete HIGH permissions.
INSERT INTO identity.role_template_permissions (template_code, permission_code)
VALUES
  ('owner', 'governance.read'), ('owner', 'governance.manage'),
  ('admin', 'governance.read'), ('admin', 'governance.manage'),
  ('manager', 'governance.read')
ON CONFLICT DO NOTHING;

INSERT INTO identity.role_permissions (tenant_id, role_id, permission_code)
SELECT role.tenant_id, role.id, template_permission.permission_code
FROM identity.roles role
JOIN identity.role_template_permissions template_permission
  ON template_permission.template_code = role.code
WHERE role.is_system = true
  AND template_permission.permission_code IN ('governance.read', 'governance.manage')
ON CONFLICT DO NOTHING;

-- Retention purge: the single cross-tenant delete path, mirroring the
-- claim functions (0005/0060). It only deletes rows older than an
-- enabled tenant policy's cutoff, re-checks the floor in SQL, works
-- in bounded SKIP LOCKED batches, records counts in purge_runs, and
-- is idempotent (a re-run finds nothing new to delete). Export
-- payloads also expire here even without a policy: expiry is a
-- property of the export, not of a retention choice.
CREATE OR REPLACE FUNCTION governance.purge_retention_batch(
  p_limit integer DEFAULT 500
)
RETURNS TABLE (data_class text, tenant_id uuid, deleted_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, governance, messaging, platform, ai,
  integrations, developer, billing, crm, recovery, campaigns
AS $$
DECLARE
  policy record;
  cutoff timestamptz;
  floor_days integer;
  removed integer;
BEGIN
  IF p_limit NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'invalid purge limit';
  END IF;

  -- Expire export payloads past their TTL (status flip, not a delete).
  UPDATE governance.export_jobs
  SET status = 'expired', payload = NULL
  WHERE status = 'ready' AND expires_at <= now();

  FOR policy IN
    SELECT p.tenant_id, p.data_class, p.retain_days
    FROM governance.retention_policies p
    WHERE p.enabled AND p.retain_days IS NOT NULL
    ORDER BY p.tenant_id, p.data_class
  LOOP
    floor_days := CASE policy.data_class
      WHEN 'audit' THEN 365
      WHEN 'usage' THEN 365
      WHEN 'invoices' THEN 2555
      WHEN 'exports' THEN 1
      ELSE 30
    END;
    IF policy.retain_days < floor_days THEN
      RAISE EXCEPTION 'retention policy below floor for %', policy.data_class;
    END IF;
    cutoff := now() - make_interval(days => policy.retain_days);
    removed := 0;

    IF policy.data_class = 'messages' THEN
      WITH candidates AS (
        SELECT m.id FROM messaging.messages m
        WHERE m.tenant_id = policy.tenant_id AND m.created_at < cutoff
          AND NOT EXISTS (
            SELECT 1 FROM recovery.attempts a
            WHERE a.tenant_id = m.tenant_id AND a.message_id = m.id
              AND a.status IN ('QUEUED', 'SENT', 'DELIVERED')
          )
        ORDER BY m.created_at, m.id
        FOR UPDATE SKIP LOCKED
        LIMIT p_limit
      ),
      uploads AS (
        DELETE FROM messaging.media_uploads u
        USING candidates c
        WHERE u.tenant_id = policy.tenant_id AND u.message_id = c.id
        RETURNING u.id
      ),
      unlinked AS (
        UPDATE recovery.attempts a SET message_id = NULL
        FROM candidates c
        WHERE a.tenant_id = policy.tenant_id AND a.message_id = c.id
        RETURNING a.id
      ),
      deleted AS (
        DELETE FROM messaging.messages m
        USING candidates c
        WHERE m.id = c.id
        RETURNING m.id
      )
      SELECT count(*) INTO removed FROM deleted;

    ELSIF policy.data_class = 'audit' THEN
      WITH candidates AS (
        SELECT a.id FROM platform.audit_log a
        WHERE a.tenant_id = policy.tenant_id AND a.created_at < cutoff
        ORDER BY a.created_at, a.id
        FOR UPDATE SKIP LOCKED
        LIMIT p_limit
      ),
      deleted AS (
        DELETE FROM platform.audit_log a USING candidates c
        WHERE a.id = c.id RETURNING a.id
      )
      SELECT count(*) INTO removed FROM deleted;

    ELSIF policy.data_class = 'usage' THEN
      WITH candidates AS (
        SELECT u.id FROM platform.usage_records u
        WHERE u.tenant_id = policy.tenant_id AND u.created_at < cutoff
        ORDER BY u.created_at, u.id
        FOR UPDATE SKIP LOCKED
        LIMIT p_limit
      ),
      deleted AS (
        DELETE FROM platform.usage_records u USING candidates c
        WHERE u.id = c.id RETURNING u.id
      )
      SELECT count(*) INTO removed FROM deleted;

    ELSIF policy.data_class = 'operator_runs' THEN
      WITH candidates AS (
        SELECT r.id FROM ai.operator_runs r
        WHERE r.tenant_id = policy.tenant_id AND r.created_at < cutoff
        ORDER BY r.created_at, r.id
        FOR UPDATE SKIP LOCKED
        LIMIT p_limit
      ),
      deleted AS (
        DELETE FROM ai.operator_runs r USING candidates c
        WHERE r.id = c.id RETURNING r.id
      )
      SELECT count(*) INTO removed FROM deleted;

    ELSIF policy.data_class = 'webhook_deliveries' THEN
      -- Inbound deliveries that are consent evidence are never purged:
      -- they are the proof of opt-in.
      WITH inbound AS (
        SELECT d.id FROM integrations.webhook_deliveries d
        WHERE d.tenant_id = policy.tenant_id AND d.received_at < cutoff
          AND NOT EXISTS (
            SELECT 1 FROM crm.communication_consent_evidence e
            WHERE e.webhook_delivery_id = d.id
          )
        ORDER BY d.received_at, d.id
        FOR UPDATE SKIP LOCKED
        LIMIT p_limit
      ),
      deleted_inbound AS (
        DELETE FROM integrations.webhook_deliveries d USING inbound c
        WHERE d.id = c.id RETURNING d.id
      ),
      outbound AS (
        SELECT d.id FROM developer.webhook_deliveries d
        WHERE d.tenant_id = policy.tenant_id AND d.created_at < cutoff
          AND d.status <> 'pending'
        ORDER BY d.created_at, d.id
        FOR UPDATE SKIP LOCKED
        LIMIT p_limit
      ),
      deleted_outbound AS (
        DELETE FROM developer.webhook_deliveries d USING outbound c
        WHERE d.id = c.id RETURNING d.id
      )
      SELECT (SELECT count(*) FROM deleted_inbound)
           + (SELECT count(*) FROM deleted_outbound)
      INTO removed;

    ELSIF policy.data_class = 'exports' THEN
      WITH candidates AS (
        SELECT e.id FROM governance.export_jobs e
        WHERE e.tenant_id = policy.tenant_id AND e.created_at < cutoff
        ORDER BY e.created_at, e.id
        FOR UPDATE SKIP LOCKED
        LIMIT p_limit
      ),
      deleted AS (
        DELETE FROM governance.export_jobs e USING candidates c
        WHERE e.id = c.id RETURNING e.id
      )
      SELECT count(*) INTO removed FROM deleted;

    ELSIF policy.data_class = 'invoices' THEN
      WITH candidates AS (
        SELECT i.id FROM billing.invoices i
        WHERE i.tenant_id = policy.tenant_id AND i.created_at < cutoff
          AND i.status IN ('paid', 'void')
        ORDER BY i.created_at, i.id
        FOR UPDATE SKIP LOCKED
        LIMIT p_limit
      ),
      lines AS (
        DELETE FROM billing.invoice_lines l USING candidates c
        WHERE l.tenant_id = policy.tenant_id AND l.invoice_id = c.id
        RETURNING l.id
      ),
      deleted AS (
        DELETE FROM billing.invoices i USING candidates c
        WHERE i.id = c.id RETURNING i.id
      )
      SELECT count(*) INTO removed FROM deleted;
    END IF;

    IF removed > 0 THEN
      INSERT INTO governance.purge_runs (tenant_id, data_class, cutoff_at, deleted_count)
      VALUES (policy.tenant_id, policy.data_class, cutoff, removed);
      data_class := policy.data_class;
      tenant_id := policy.tenant_id;
      deleted_count := removed;
      RETURN NEXT;
    END IF;
  END LOOP;
  RETURN;
END;
$$;
REVOKE ALL ON FUNCTION governance.purge_retention_batch(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION governance.purge_retention_batch(integer) TO platform_app;

-- Migrator probe: fail rather than ship a governance table without
-- forced RLS or with runtime DELETE.
DO $$
DECLARE
  probe record;
BEGIN
  FOR probe IN
    SELECT relname, relrowsecurity, relforcerowsecurity
    FROM pg_class
    WHERE relnamespace = 'governance'::regnamespace
      AND relname IN (
        'retention_policies', 'export_jobs', 'erasure_records', 'purge_runs'
      )
  LOOP
    IF NOT probe.relrowsecurity OR NOT probe.relforcerowsecurity THEN
      RAISE EXCEPTION 'governance.% must have FORCE ROW LEVEL SECURITY', probe.relname;
    END IF;
    IF has_table_privilege('platform_app', 'governance.' || probe.relname, 'DELETE') THEN
      RAISE EXCEPTION 'platform_app must not DELETE governance.%', probe.relname;
    END IF;
  END LOOP;
END;
$$;

COMMIT;
