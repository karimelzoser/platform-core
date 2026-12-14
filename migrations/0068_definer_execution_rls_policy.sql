-- Cross-tenant SECURITY DEFINER functions (developer.resolve_api_key,
-- developer.materialize/claim_webhook_deliveries, automation.claim_due_runs,
-- governance.purge_retention_batch, platform.observability_queue_snapshot,
-- ai.claim_operator_channel_triggers) run as the function owner
-- (platform_migrator, NOBYPASSRLS). Tables created from 0046 onward use
-- FORCE ROW LEVEL SECURITY, so the tenant_isolation policy also applies
-- inside those functions and they can no longer see other tenants' rows:
-- the resolver returns nothing, claims find no work, purge sees no
-- policies. Pre-0046 tables only ENABLE row security, which is why the
-- older claim/resolver functions (0005/0006/0020) work.
--
-- Restore the intended narrow cross-tenant path without weakening
-- runtime isolation: a permissive policy that only matches while the
-- runtime role (session_user = platform_app) is executing a
-- SECURITY DEFINER function owned by the migrator
-- (current_user = platform_migrator). Direct platform_app queries have
-- current_user = platform_app and stay tenant-isolated; direct migrator
-- sessions have session_user = platform_migrator and stay forced.
-- The functions themselves remain the only cross-tenant surface: they
-- are revoked from PUBLIC, granted only to platform_app, and each one
-- bounds what it returns or mutates.

BEGIN;

DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT n.nspname AS schema_name, c.relname AS table_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND c.relforcerowsecurity
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    ORDER BY n.nspname, c.relname
  LOOP
    EXECUTE format(
      'DROP POLICY IF EXISTS definer_execution ON %I.%I',
      target.schema_name, target.table_name
    );
    EXECUTE format(
      'CREATE POLICY definer_execution ON %I.%I '
      'USING (session_user = ''platform_app'' '
      'AND current_user = ''platform_migrator'') '
      'WITH CHECK (session_user = ''platform_app'' '
      'AND current_user = ''platform_migrator'')',
      target.schema_name, target.table_name
    );
  END LOOP;
END;
$$;

COMMIT;
