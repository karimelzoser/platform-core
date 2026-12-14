#!/usr/bin/env sh
# Tracked, idempotent VPS migration runner.
#
# This ports the hosted pattern (scripts/hosted/migrate.sh) to the VPS
# migrator image: every migration runs in its own transaction under an
# advisory transaction lock, is recorded in platform.schema_migrations with
# the SHA-256 of the file that was applied, is skipped on re-run, and aborts
# the run if an already-applied migration's file content has changed.
# Migrations 0001-0003 are additionally verified against migrations/SHA256SUMS
# before anything touches the database. Migration files are append-only:
# never edit an applied migration; add a new numbered file instead.
#
# First run against the already-deployed VPS database
# ----------------------------------------------------
# The old VPS runner applied migrations 0001-0047 without recording them in
# platform.schema_migrations (the table exists, created by 0001, but is
# empty). Re-running those files would fail on duplicate objects, so when
# the ledger is empty this runner first probes the schema for evidence of
# each migration (see baseline_probe below: a table, index, function,
# permission row, grant, column or constraint that only that migration
# creates). Exactly one of these happens:
#
#   * No evidence at all (fresh database): nothing is baselined; every
#     migration is applied and recorded normally.
#   * Evidence for a contiguous prefix 0001..N (the deployed VPS: N=0047):
#     versions 0001..N are recorded in the ledger as baselined WITHOUT
#     re-running their SQL, with the checksum of the current files, and
#     migrations after N (0048, 0049, ...) are then applied normally.
#     Baselining pins the current file checksums; it cannot prove the
#     legacy database was built from byte-identical files, which is why
#     0001-0003 are still verified against SHA256SUMS first.
#   * Evidence with a gap (a later migration's objects exist but an earlier
#     one's do not): the schema does not match any prefix this runner can
#     safely assume, so it aborts without changing anything. Investigate
#     manually; do not force it.
#
# An operator who has verified the applied state out of band may set
# PLATFORM_MIGRATIONS_BASELINE_THROUGH=NNNN to baseline through that version
# instead of the probed prefix (for example a legacy database that already
# contains a migration newer than the probe map). It is honoured only when
# the ledger is empty, the version exists, schema evidence for 0001 is
# present (so it cannot baseline a fresh database by mistake), and it does
# not claim less than the probed evidence. Remove it after the first run:
# with a non-empty ledger it aborts the run instead of being ignored.
#
# Re-running after the first tracked run is a no-op: every version is found
# in the ledger, its checksum is verified, and it is skipped. The same
# holds for upgrade and for restore of a backup taken after tracking
# started (ledger rows restore with the dump) or before it (empty ledger,
# baseline probing applies as above). A ledger containing a version with
# no matching file (database newer than this image) aborts the run rather
# than silently starting older code against a newer schema.
#
# Each migration file must be a single transaction: a leading BEGIN; and a
# trailing COMMIT; are stripped and replaced by the runner's transaction so
# the migration and its ledger row commit atomically. Statements that
# cannot run in a transaction (for example CREATE INDEX CONCURRENTLY) are
# not supported by this runner, matching scripts/hosted/migrate.sh.
#
# Environment:
#   DATABASE_URL (or PLATFORM_MIGRATOR_DATABASE_URL)  migrator connection
#   PLATFORM_MIGRATIONS_DIR                           default /workspace/migrations
#   PLATFORM_MIGRATIONS_BASELINE_THROUGH              operator baseline, see above
#   PLATFORM_MIGRATIONS_DRY_RUN=1 / --dry-run         verify files, print plan, no DB
set -eu

dry_run=0
if [ "${PLATFORM_MIGRATIONS_DRY_RUN:-}" = "1" ]; then
  dry_run=1
fi
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

migrations_dir="${PLATFORM_MIGRATIONS_DIR:-}"
if [ -z "$migrations_dir" ]; then
  if [ -d /workspace/migrations ]; then
    migrations_dir=/workspace/migrations
  else
    migrations_dir=migrations
  fi
fi
[ -d "$migrations_dir" ] || {
  echo "Migrations directory not found: $migrations_dir" >&2
  exit 1
}

database_url="${DATABASE_URL:-${PLATFORM_MIGRATOR_DATABASE_URL:-}}"
if [ "$dry_run" -eq 0 ] && [ -z "$database_url" ]; then
  echo "DATABASE_URL is required" >&2
  exit 1
fi

# Baseline evidence per migration: "<kind> <argument>". Each probe names an
# object or row that only that migration creates and that no later migration
# removes, so evidence is monotonic over applied prefixes. Kinds:
#   table|index <schema.name>          to_regclass exists
#   plain_index <schema.name>          index exists and is not constraint-backed
#   function <schema.name>             pg_proc entry exists
#   funcbody <schema.name:needle>      function body contains needle
#   funcdefiner <schema.name>          function is SECURITY DEFINER
#   permission <code>                  identity.permissions row exists
#   template_permission <tpl:code>     identity.role_template_permissions row
#   schema_usage <schema>              platform_app has USAGE on the schema
#   table_privilege <schema.tbl:PRIV>  platform_app has the table privilege
#   column <schema.table.column>       column exists
#   column_absent <schema.table.column> table exists, column was dropped
#   constraint <name>                  pg_constraint entry exists
#   connector_definition <key>         integrations.connector_definitions row exists
# New migrations need a probe here only so a future untracked legacy
# database could be baselined past them; tracked databases never probe.
baseline_probe() {
  case "$1" in
    0001) echo "table identity.organizations" ;;
    0002) echo "table identity.role_templates" ;;
    0003) echo "table crm.customers" ;;
    0004) echo "table integrations.connections" ;;
    0005) echo "function platform.claim_outbox_events" ;;
    0006) echo "function integrations.resolve_webhook_connection" ;;
    0007) echo "permission crm.customers.merge" ;;
    0008) echo "template_permission owner:crm.customers.merge" ;;
    # 0009 only re-inserts the export permission/grants 0002 already created
    # (ON CONFLICT DO NOTHING) and rebuilds system roles, so it leaves no
    # schema evidence of its own. Baselining it together with 0008 is safe:
    # skipping it changes nothing observable.
    0009) echo "template_permission owner:crm.customers.merge" ;;
    0010) echo "permission crm.customers.import" ;;
    0011) echo "table messaging.conversations" ;;
    0012) echo "table tickets.records" ;;
    0013) echo "function integrations.claim_webhook_deliveries" ;;
    0014) echo "schema_usage messaging" ;;
    0015) echo "index messaging.messaging_outbound_delivery_pending_idx" ;;
    0016) echo "function messaging.claim_outbound_messages" ;;
    0017) echo "table messaging.templates" ;;
    0018) echo "table messaging.message_attachments" ;;
    0019) echo "table messaging.media_uploads" ;;
    0020) echo "table tickets.sla_policies" ;;
    0021) echo "funcbody tickets.claim_due_sla_tickets:first-response-breached" ;;
    0022) echo "table crm.communication_consent_evidence" ;;
    0023) echo "table_privilege crm.contact_points:DELETE" ;;
    0024) echo "function integrations.claim_sync_runs" ;;
    0025) echo "table integrations.webhook_subscriptions" ;;
    0026) echo "table integrations.provider_actions" ;;
    0027) echo "table commerce.stores" ;;
    0028) echo "permission commerce.stores.manage" ;;
    0029) echo "column commerce.fulfillment_lines.order_id" ;;
    0030) echo "table commerce.order_workflows" ;;
    0031) echo "table shipping.shipments" ;;
    0032) echo "constraint shipping_shipments_order_identity_unique" ;;
    0033) echo "column_absent shipping.rescue_cases.order_id" ;;
    0034) echo "table shipping.locations" ;;
    0035) echo "funcdefiner shipping.sync_label_lifecycle" ;;
    0036) echo "table platform.usage_records" ;;
    0037) echo "table identity.organization_invitations" ;;
    0038) echo "function identity.current_actor_has_permission" ;;
    0039) echo "funcbody identity.accept_organization_invitation_internal:user_record.keycloak_subject" ;;
    0040) echo "funcbody identity.guard_privileged_role_assignment:v_old_role_privileged" ;;
    0041) echo "table identity.organization_business_profiles" ;;
    0042) echo "table returns.requests" ;;
    0043) echo "table recovery.opportunities" ;;
    0044) echo "function crm.assert_verified_consent_evidence_insert" ;;
    0045) echo "funcbody crm.assert_verified_opt_in_transition:consent_delivery_reference" ;;
    0046) echo "table sales.leads" ;;
    0047) echo "index sales.sales_opportunities_one_per_lead_idx" ;;
    0048) echo "table campaigns.campaigns" ;;
    # Before 0049 this name exists as a UNIQUE constraint (and its backing
    # index); only the plain index 0049 creates proves 0049 was applied.
    0049) echo "plain_index messaging.messaging_messages_provider_identity_unique" ;;
    0050) echo "table messaging.conversation_read_states" ;;
    0051) echo "table automation.automations" ;;
    0052) echo "table configuration.bundles" ;;
    # 0053 creates no table; it replaces a function that already exists from
    # 0006 and seeds a connector definition row, so no probe kind can prove
    # it monotonically. An untracked legacy database cannot be auto-baselined
    # past 0053; tracked databases apply it normally.
    0054) echo "table ai.tool_grants" ;;
    0055) echo "table knowledge.documents" ;;
    0056) echo "table ai.operator_configs" ;;
    0057) echo "table custom_data.object_types" ;;
    0058) echo "plain_index messaging.analytics_messages_tenant_sent_idx" ;;
    0059) echo "table billing.subscriptions" ;;
    0060) echo "table developer.api_keys" ;;
    0061) echo "table governance.retention_policies" ;;
    0062) echo "function platform.observability_queue_snapshot" ;;
    # 0063 only adds plain indexes; the inbox-order index proves it applied.
    0063) echo "plain_index messaging.messaging_conversations_inbox_order_idx" ;;
    # 0064 only seeds connector definition rows (global config, no tenant
    # table, so no RLS); the web-chat definition proves it applied.
    0064) echo "connector_definition web-chat" ;;
    # 0065 only seeds connector definition rows (global config, no tenant
    # table, so no RLS); the woocommerce definition proves it applied.
    0065) echo "connector_definition woocommerce" ;;
    # 0066 seeds carrier/payment definitions and creates the commerce
    # sync applier ledger table (tenant-owned, RLS in the migration).
    0066) echo "table commerce.sync_command_applications" ;;
    # 0067 adds the operator channel-trigger ledger and eval results
    # (tenant-owned, RLS in the migration).
    0067) echo "table ai.operator_channel_triggers" ;;
    *) echo "" ;;
  esac
}

# Collect migration files in version order; reject duplicates up front.
migration_files=""
seen_versions=""
file_count=0
for migration in "$migrations_dir"/[0-9][0-9][0-9][0-9]_*.sql; do
  [ -f "$migration" ] || continue
  name=$(basename "$migration")
  version=${name%%_*}
  case " $seen_versions " in
    *" $version "*)
      echo "Duplicate migration version $version ($name); refusing to run." >&2
      exit 1
      ;;
  esac
  seen_versions="$seen_versions $version"
  migration_files="$migration_files $migration"
  file_count=$((file_count + 1))
done
[ "$file_count" -gt 0 ] || {
  echo "No migrations found in $migrations_dir" >&2
  exit 1
}

version_number() {
  # 0047 -> 47, for numeric comparison in POSIX sh.
  printf '%s' "$1" | sed 's/^0*//'
}

checksum_of() {
  sha256sum "$1" | awk '{print $1}'
}

# Immutable migrations 0001-0003 are checksum-pinned in SHA256SUMS. The file
# ships inside the migrator image (COPY migrations); its absence means the
# image or directory is wrong, so fail closed instead of skipping the check.
verify_immutable_checksums() {
  sums_file="$migrations_dir/SHA256SUMS"
  [ -f "$sums_file" ] || {
    echo "Missing $sums_file; refusing to run without immutable-migration checksums." >&2
    exit 1
  }
  while read -r expected path; do
    [ -n "$expected" ] || continue
    name=$(basename "$path")
    file="$migrations_dir/$name"
    [ -f "$file" ] || {
      echo "Missing immutable migration: $name" >&2
      exit 1
    }
    actual=$(checksum_of "$file")
    [ "$actual" = "$expected" ] || {
      echo "Immutable migration checksum mismatch: $name" >&2
      exit 1
    }
  done <"$sums_file"
}

verify_immutable_checksums

baseline_through_override="${PLATFORM_MIGRATIONS_BASELINE_THROUGH:-}"
if [ -n "$baseline_through_override" ]; then
  case "$baseline_through_override" in
    [0-9][0-9][0-9][0-9]) ;;
    *)
      echo "PLATFORM_MIGRATIONS_BASELINE_THROUGH must be a 4-digit version, got: $baseline_through_override" >&2
      exit 1
      ;;
  esac
  case " $seen_versions " in
    *" $baseline_through_override "*) ;;
    *)
      echo "PLATFORM_MIGRATIONS_BASELINE_THROUGH=$baseline_through_override has no matching migration file." >&2
      exit 1
      ;;
  esac
fi

if [ "$dry_run" -eq 1 ]; then
  echo "DRY RUN: no database connection. Migrations in $migrations_dir:"
  for migration in $migration_files; do
    name=$(basename "$migration")
    version=${name%%_*}
    probe=$(baseline_probe "$version")
    if [ -z "$probe" ]; then
      probe="NO-PROBE (tracked runs apply it normally; an untracked legacy database cannot be auto-baselined past it)"
    fi
    printf '%s %s probe=%s file=%s\n' "$version" "$(checksum_of "$migration")" "$probe" "$name"
  done
  echo "Immutable checksums verified. $file_count migration(s) would be checked against platform.schema_migrations, skipped if already applied with a matching checksum, and applied in per-migration transactions otherwise."
  exit 0
fi

psql_query() {
  # $1 = SQL returning a single value. Markers in the SQL identify the query
  # for the stub-psql unit test; they are plain comments to PostgreSQL.
  psql "$database_url" -v ON_ERROR_STOP=1 -At -c "$1"
}

# Ledger bootstrap, following scripts/hosted/migrate.sh. On the legacy VPS
# database the table already exists (created by 0001, checksum nullable);
# CREATE TABLE IF NOT EXISTS leaves it untouched and baseline/apply rows
# always carry a checksum.
psql "$database_url" -v ON_ERROR_STOP=1 <<'SQL'
/* platform-migration-ledger-bootstrap */
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('preneura-platform-migrations'));
CREATE SCHEMA IF NOT EXISTS platform AUTHORIZATION platform_migrator;
CREATE TABLE IF NOT EXISTS platform.schema_migrations (
  version text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  description text NOT NULL
);
DO $$
DECLARE
  ledger_owner text;
BEGIN
  SELECT role.rolname INTO ledger_owner
  FROM pg_class class
  JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
  JOIN pg_roles role ON role.oid = class.relowner
  WHERE namespace.nspname = 'platform' AND class.relname = 'schema_migrations';
  IF ledger_owner <> 'platform_migrator'
     AND (current_user = ledger_owner
          OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolsuper)) THEN
    ALTER TABLE platform.schema_migrations OWNER TO platform_migrator;
  END IF;
  -- Runtime must not manage migration history (also revoked by 0001).
  REVOKE ALL ON platform.schema_migrations FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_app') THEN
    REVOKE ALL ON platform.schema_migrations FROM platform_app;
  END IF;
END
$$;
COMMIT;
SQL

ledger_count=$(psql_query "/* platform-migration-ledger-count */ SELECT count(*) FROM platform.schema_migrations;")

# A ledger version with no file means the database is newer than this image.
ledger_versions=$(psql_query "/* platform-migration-ledger-versions */ SELECT version FROM platform.schema_migrations ORDER BY version;")
for ledger_version in $ledger_versions; do
  case " $seen_versions " in
    *" $ledger_version "*) ;;
    *)
      echo "platform.schema_migrations contains version $ledger_version with no migration file in $migrations_dir." >&2
      echo "The database is newer than this migrator image; refusing to run older migrations against it." >&2
      exit 1
      ;;
  esac
done

sql_literal() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/''/g")"
}

permissions_tables_exist=""
probe_applied() {
  # $1 = version. Echoes t or f.
  probe=$(baseline_probe "$1")
  if [ -z "$probe" ]; then
    echo f
    return
  fi
  kind=${probe%% *}
  arg=${probe#* }
  marker="/* platform-migration-probe version=$1 kind=$kind arg=$arg */"
  case "$kind" in
    table | index)
      psql_query "$marker SELECT to_regclass($(sql_literal "$arg")) IS NOT NULL;"
      ;;
    plain_index)
      schema=${arg%%.*}
      index_name=${arg#*.}
      psql_query "$marker SELECT EXISTS (
        SELECT 1 FROM pg_class class
        JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
        WHERE namespace.nspname = $(sql_literal "$schema")
          AND class.relname = $(sql_literal "$index_name")
          AND class.relkind = 'i'
          AND NOT EXISTS (
            SELECT 1 FROM pg_constraint constraint_row
            WHERE constraint_row.conindid = class.oid
          )
      );"
      ;;
    function)
      schema=${arg%%.*}
      function_name=${arg#*.}
      psql_query "$marker SELECT EXISTS (
        SELECT 1 FROM pg_proc proc
        JOIN pg_namespace namespace ON namespace.oid = proc.pronamespace
        WHERE namespace.nspname = $(sql_literal "$schema")
          AND proc.proname = $(sql_literal "$function_name")
      );"
      ;;
    funcbody)
      qualified=${arg%%:*}
      needle=${arg#*:}
      schema=${qualified%%.*}
      function_name=${qualified#*.}
      needle_pattern=$(printf '%s' "$needle" | sed 's/[\\%_]/\\&/g')
      psql_query "$marker SELECT EXISTS (
        SELECT 1 FROM pg_proc proc
        JOIN pg_namespace namespace ON namespace.oid = proc.pronamespace
        WHERE namespace.nspname = $(sql_literal "$schema")
          AND proc.proname = $(sql_literal "$function_name")
          AND proc.prosrc LIKE $(sql_literal "%$needle_pattern%") ESCAPE '\'
      );"
      ;;
    funcdefiner)
      schema=${arg%%.*}
      function_name=${arg#*.}
      psql_query "$marker SELECT EXISTS (
        SELECT 1 FROM pg_proc proc
        JOIN pg_namespace namespace ON namespace.oid = proc.pronamespace
        WHERE namespace.nspname = $(sql_literal "$schema")
          AND proc.proname = $(sql_literal "$function_name")
          AND proc.prosecdef
      );"
      ;;
    permission | template_permission)
      # These tables only exist once 0002 has run; referencing them before
      # that would error instead of reporting "not applied".
      if [ -z "$permissions_tables_exist" ]; then
        permissions_tables_exist=$(psql_query "/* platform-migration-permissions-tables */ SELECT to_regclass('identity.permissions') IS NOT NULL AND to_regclass('identity.role_template_permissions') IS NOT NULL;")
      fi
      if [ "$permissions_tables_exist" != "t" ]; then
        echo f
        return
      fi
      if [ "$kind" = "permission" ]; then
        psql_query "$marker SELECT EXISTS (
          SELECT 1 FROM identity.permissions WHERE code = $(sql_literal "$arg")
        );"
      else
        template_code=${arg%%:*}
        permission_code=${arg#*:}
        psql_query "$marker SELECT EXISTS (
          SELECT 1 FROM identity.role_template_permissions
          WHERE template_code = $(sql_literal "$template_code")
            AND permission_code = $(sql_literal "$permission_code")
        );"
      fi
      ;;
    schema_usage)
      psql_query "$marker SELECT CASE
        WHEN to_regnamespace($(sql_literal "$arg")) IS NULL THEN false
        WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_app') THEN false
        ELSE has_schema_privilege('platform_app', $(sql_literal "$arg"), 'USAGE')
      END;"
      ;;
    table_privilege)
      qualified=${arg%%:*}
      privilege=${arg#*:}
      psql_query "$marker SELECT CASE
        WHEN to_regclass($(sql_literal "$qualified")) IS NULL THEN false
        WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_app') THEN false
        ELSE has_table_privilege('platform_app', $(sql_literal "$qualified"), $(sql_literal "$privilege"))
      END;"
      ;;
    column | column_absent)
      schema=$(printf '%s' "$arg" | cut -d. -f1)
      table_name=$(printf '%s' "$arg" | cut -d. -f2)
      column_name=$(printf '%s' "$arg" | cut -d. -f3)
      column_exists="EXISTS (
        SELECT 1 FROM pg_attribute attribute
        JOIN pg_class class ON class.oid = attribute.attrelid
        JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
        WHERE namespace.nspname = $(sql_literal "$schema")
          AND class.relname = $(sql_literal "$table_name")
          AND attribute.attname = $(sql_literal "$column_name")
          AND attribute.attnum > 0 AND NOT attribute.attisdropped
      )"
      if [ "$kind" = "column" ]; then
        psql_query "$marker SELECT $column_exists;"
      else
        psql_query "$marker SELECT to_regclass($(sql_literal "$schema.$table_name")) IS NOT NULL AND NOT $column_exists;"
      fi
      ;;
    constraint)
      psql_query "$marker SELECT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = $(sql_literal "$arg")
      );"
      ;;
    connector_definition)
      # The table only exists once 0004 has run; guard like permission.
      if [ "$(psql_query "/* platform-migration-connector-definitions-table */ SELECT to_regclass('integrations.connector_definitions') IS NOT NULL;")" != "t" ]; then
        echo f
        return
      fi
      psql_query "$marker SELECT EXISTS (
        SELECT 1 FROM integrations.connector_definitions WHERE key = $(sql_literal "$arg")
      );"
      ;;
    *)
      echo "Unknown baseline probe kind: $kind" >&2
      exit 1
      ;;
  esac
}

if [ "$ledger_count" -eq 0 ]; then
  # Empty ledger: fresh database, or legacy database applied by the old
  # untracked runner. Probe for a contiguous applied prefix.
  probed_through=""
  gap_version=""
  inconsistent_version=""
  for migration in $migration_files; do
    name=$(basename "$migration")
    version=${name%%_*}
    applied=$(probe_applied "$version")
    case "$applied" in
      t)
        if [ -n "$gap_version" ]; then
          inconsistent_version=$version
          break
        fi
        probed_through=$version
        ;;
      f)
        if [ -z "$gap_version" ]; then
          gap_version=$version
        fi
        ;;
      *)
        echo "Baseline probe for $name returned unexpected value: $applied" >&2
        exit 1
        ;;
    esac
  done
  if [ -n "$inconsistent_version" ]; then
    echo "Schema evidence is inconsistent: migration $gap_version shows no evidence of being applied, but $inconsistent_version does." >&2
    echo "Refusing to baseline or re-run migrations against a schema that matches no applied prefix. Investigate manually." >&2
    exit 1
  fi

  baseline_through=$probed_through
  if [ -n "$baseline_through_override" ]; then
    if [ -z "$probed_through" ]; then
      echo "PLATFORM_MIGRATIONS_BASELINE_THROUGH=$baseline_through_override is set but the schema shows no evidence of any applied migration." >&2
      echo "Refusing to baseline a database that looks fresh; unset it to apply migrations normally." >&2
      exit 1
    fi
    if [ "$(version_number "$baseline_through_override")" -lt "$(version_number "$probed_through")" ]; then
      echo "PLATFORM_MIGRATIONS_BASELINE_THROUGH=$baseline_through_override claims less than the probed applied prefix (through $probed_through)." >&2
      echo "Refusing to re-run migrations whose objects already exist." >&2
      exit 1
    fi
    if [ "$baseline_through_override" != "$probed_through" ]; then
      echo "WARNING: operator baseline through $baseline_through_override exceeds probed schema evidence (through $probed_through); trusting the operator assertion." >&2
    fi
    baseline_through=$baseline_through_override
  fi

  if [ -n "$baseline_through" ]; then
    echo "Empty migration ledger with schema evidence through $baseline_through: recording baseline without re-running those migrations."
    baseline_values=""
    for migration in $migration_files; do
      name=$(basename "$migration")
      version=${name%%_*}
      if [ "$(version_number "$version")" -gt "$(version_number "$baseline_through")" ]; then
        break
      fi
      description="$name (baselined: applied before ledger tracking)"
      baseline_values="$baseline_values
  ($(sql_literal "$version"), $(sql_literal "$(checksum_of "$migration")"), $(sql_literal "$description")),"
      echo "BASELINE $name"
    done
    baseline_values=${baseline_values%,}
    # Insert only if the ledger is still empty under the lock, so a
    # concurrent migrator that already baselined/applied wins and this run
    # simply proceeds to the skip/apply phase.
    psql "$database_url" -v ON_ERROR_STOP=1 <<SQL
/* platform-migration-baseline */
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('preneura-platform-migrations'));
SET LOCAL lock_timeout = '60s';
INSERT INTO platform.schema_migrations (version, checksum, description)
SELECT candidate.version, candidate.checksum, candidate.description
FROM (VALUES$baseline_values
) AS candidate(version, checksum, description)
WHERE NOT EXISTS (SELECT 1 FROM platform.schema_migrations)
ON CONFLICT (version) DO NOTHING;
COMMIT;
SQL
  else
    echo "Empty migration ledger and no schema evidence: fresh database, applying all migrations."
  fi
elif [ -n "$baseline_through_override" ]; then
  echo "PLATFORM_MIGRATIONS_BASELINE_THROUGH is set but platform.schema_migrations already contains $ledger_count row(s)." >&2
  echo "Remove the variable; baselining only applies to the first tracked run." >&2
  exit 1
fi

body=""
cleanup() {
  if [ -n "$body" ] && [ -f "$body" ]; then
    rm -f "$body"
  fi
}
trap cleanup EXIT INT TERM

for migration in $migration_files; do
  name=$(basename "$migration")
  version=${name%%_*}
  checksum=$(checksum_of "$migration")

  body=$(mktemp)
  # Strip the file's own transaction wrapper (first BEGIN; / last COMMIT;)
  # so the migration and its ledger row commit in one transaction.
  awk '
    { lines[NR] = $0 }
    END {
      last = NR
      while (last > 0 && lines[last] ~ /^[[:space:]]*$/) last--
      begin_removed = 0
      for (i = 1; i <= last; i++) {
        if (!begin_removed && lines[i] == "BEGIN;") { begin_removed = 1; continue }
        if (i == last && lines[i] == "COMMIT;") continue
        print lines[i]
      }
    }
  ' "$migration" >"$body"

  {
    cat <<'SQL'
/* platform-migration-apply */
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('preneura-platform-migrations'));
SET LOCAL lock_timeout = '60s';
SELECT
  EXISTS (
    SELECT 1 FROM platform.schema_migrations WHERE version = :'migration_version'
  ) AS migration_applied,
  COALESCE((
    SELECT checksum IS NOT NULL AND checksum = :'migration_checksum'
    FROM platform.schema_migrations
    WHERE version = :'migration_version'
  ), true) AS checksum_matches
\gset
\if :migration_applied
  \if :checksum_matches
    \echo SKIP :migration_description
  \else
    \echo Applied migration checksum changed, refusing to continue: :migration_description
    \quit 3
  \endif
\else
SQL
    cat "$body"
    cat <<'SQL'
INSERT INTO platform.schema_migrations (version, checksum, description)
VALUES (:'migration_version', :'migration_checksum', :'migration_description');
\echo APPLIED :migration_description
\endif
COMMIT;
SQL
  } | psql "$database_url" \
    -v ON_ERROR_STOP=1 \
    -v migration_version="$version" \
    -v migration_checksum="$checksum" \
    -v migration_description="$name"

  rm -f "$body"
  body=""
done

trap - EXIT INT TERM
printf '%s\n' "PRENEURA VPS migrations verified ($file_count migration(s) tracked)."
