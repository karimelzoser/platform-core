#!/usr/bin/env sh
# Restore drill (queue item 22): prove a backup actually restores, without
# ever touching production data.
#
#   verify checksums -> restore platform.dump into a scratch database ->
#   tracked migrator against scratch (baselines legacy ledgers, applies
#   anything newer) -> migration-ledger check -> row-count sanity ->
#   API boot check against scratch -> measured report -> drop scratch.
#
# The scratch database name is hard-guarded: it must match
# platform_restore_drill[_suffix]. Production database names are refused
# outright, so a typo cannot turn a drill into a destructive restore.
#
# Usage: scripts/vps/restore-drill.sh /path/to/backup
#          [--scratch-db platform_restore_drill_x] [--keep]
#          [--skip-boot-check] [--dry-run]
# Report: $OPS_STATE_DIR/restore-drills/<stamp>.md (RPO/RTO measured).
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=ops-lib.sh
. "$SCRIPT_DIR/ops-lib.sh"

backup_dir=""
scratch_db=""
keep=0
skip_boot=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --keep) keep=1 ;;
    --skip-boot-check) skip_boot=1 ;;
    --scratch-db)
      shift
      [ $# -gt 0 ] || die "--scratch-db needs a value"
      scratch_db=$1
      ;;
    -h | --help)
      log "Usage: $0 /path/to/backup [--scratch-db platform_restore_drill_x] [--keep] [--skip-boot-check] [--dry-run]"
      exit 0
      ;;
    -*) die "Unknown argument: $1" ;;
    *)
      [ -z "$backup_dir" ] || die "Exactly one backup directory expected."
      backup_dir=$1
      ;;
  esac
  shift
done
export DRY_RUN
[ -n "$backup_dir" ] && [ -d "$backup_dir" ] || die "Usage: $0 /path/to/backup [--scratch-db platform_restore_drill_x] [--keep] [--skip-boot-check] [--dry-run]"

load_env_file
resolve_ops_paths
guard_hostname

if [ -z "$scratch_db" ]; then
  scratch_db="platform_restore_drill_$(date -u +%Y%m%d%H%M%S)"
fi
# Hard guard: scratch names only. Production names are refused by shape,
# not by a list someone can forget to update.
case "$scratch_db" in
  platform_restore_drill | platform_restore_drill_*[!a-z0-9_]*)
    die "Refusing drill: scratch database '$scratch_db' must match platform_restore_drill or platform_restore_drill_<lowercase_suffix>."
    ;;
  platform_restore_drill_*) ;;
  *)
    die "Refusing drill: scratch database '$scratch_db' must match platform_restore_drill[_suffix]. Production databases (platform, keycloak, temporal, ...) are never drill targets."
    ;;
esac
case "$scratch_db" in
  platform | keycloak | temporal | temporal_visibility | postgres)
    die "Refusing drill against production database '$scratch_db'."
    ;;
esac

manifest_value() {
  sed -n "s/^$1=//p" "$backup_dir/manifest.txt" 2>/dev/null | head -n 1
}
backup_id=$(manifest_value backup_id)
created_at=$(manifest_value created_at)
log "Backup:      $backup_dir (id ${backup_id:-unknown}, created ${created_at:-unknown})"
log "Scratch DB:  $scratch_db (production databases are never touched)"

if [ "$DRY_RUN" = "1" ]; then
  log "Dry run plan:"
  log "+ verify-backup.sh $backup_dir"
  log "+ CREATE DATABASE $scratch_db; pg_restore platform.dump into it"
  log "+ tracked migrator against scratch; ledger + row-count checks"
  log "+ API boot check against scratch (unless --skip-boot-check)"
  log "+ write drill report with measured RPO/RTO; drop scratch (unless --keep)"
  exit 0
fi

require_command "$DOCKER_BIN"
drill_start=$(epoch_now)

# 1. The backup must verify before it earns a restore attempt.
"$SCRIPT_DIR/verify-backup.sh" "$backup_dir"

# 2. Plaintext platform dump (decrypt to temp when encrypted).
tmp_dir=$(mktemp -d)
scratch_created=0
cleanup() {
  rm -rf "$tmp_dir"
  if [ "$scratch_created" = "1" ] && [ "$keep" != "1" ]; then
    pg_psql postgres -c "DROP DATABASE IF EXISTS $scratch_db WITH (FORCE);" >/dev/null 2>&1 || true
    log "Scratch database $scratch_db dropped."
  fi
}
trap cleanup EXIT INT TERM

dump=""
for candidate in "$backup_dir/platform.dump" "$backup_dir/platform.dump.age" "$backup_dir/platform.dump.gpg"; do
  if [ -f "$candidate" ]; then
    dump=$candidate
    break
  fi
done
[ -n "$dump" ] || die "Backup is missing platform.dump[.age|.gpg]"
case "$dump" in
  *.age)
    require_command age
    [ -n "${BACKUP_AGE_IDENTITY_FILE:-}" ] || die "Set BACKUP_AGE_IDENTITY_FILE to decrypt this backup."
    age --decrypt --identity "$BACKUP_AGE_IDENTITY_FILE" --output "$tmp_dir/platform.dump" "$dump"
    ;;
  *.gpg)
    require_command gpg
    gpg --batch --yes --decrypt --output "$tmp_dir/platform.dump" "$dump"
    ;;
  *) cp "$dump" "$tmp_dir/platform.dump" ;;
esac

# 3. Restore into scratch. Roles already exist in this cluster; a full
#    cluster DR restores globals.sql first (see restore.sh / runbook).
log "Restoring into scratch database $scratch_db ..."
pg_psql postgres -c "DROP DATABASE IF EXISTS $scratch_db WITH (FORCE);" >/dev/null
pg_psql postgres -c "CREATE DATABASE $scratch_db OWNER platform_admin;" >/dev/null
scratch_created=1
PGPASSWORD=${POSTGRES_ADMIN_PASSWORD:-} compose exec -T -e PGPASSWORD postgres \
  pg_restore -U platform_admin -d "$scratch_db" --exit-on-error <"$tmp_dir/platform.dump" \
  || die "pg_restore into scratch failed; backup does not restore cleanly"
restore_done=$(epoch_now)
log "ok       pg_restore into scratch ($((restore_done - drill_start))s so far)"

# 4. Tracked migrator against scratch: baselines a legacy empty ledger,
#    applies anything newer than the backup, aborts on checksum drift.
log "Running tracked migrator against scratch..."
DATABASE_URL="postgresql://platform_migrator:${PLATFORM_MIGRATOR_DB_PASSWORD:-}@postgres:5432/$scratch_db" \
  compose run --rm --no-deps -e DATABASE_URL migrate \
  || die "Migrator failed against restored scratch database"

# 5. Ledger + row-count sanity.
repo_migrations=$(ls "$REPO_ROOT"/migrations/[0-9]*.sql | wc -l | tr -d ' ')
ledger_count=$(pg_psql "$scratch_db" -tAc "SELECT count(*) FROM platform.schema_migrations;")
ledger_max=$(pg_psql "$scratch_db" -tAc "SELECT coalesce(max(version),'none') FROM platform.schema_migrations;")
log "Ledger: $ledger_count migrations recorded (repo has $repo_migrations), max version $ledger_max"
if [ "$ledger_count" != "$repo_migrations" ]; then
  die "Ledger check failed: scratch records $ledger_count migrations, repo has $repo_migrations."
fi
row_counts=""
for table in identity.organizations identity.users crm.customers platform.outbox_events; do
  count=$(pg_psql "$scratch_db" -tAc "SELECT count(*) FROM $table;") \
    || die "Row-count query failed for $table"
  log "ok       $table rows: $count"
  row_counts="${row_counts}
- $table: $count"
done

# 6. API boot check against scratch: the real image, real config path,
#    health/live must answer. OPA/Keycloak env comes from compose; only
#    the database is swapped to scratch.
boot_result=skipped
if [ "$skip_boot" = "0" ]; then
  log "Booting API image against scratch database..."
  DATABASE_URL="postgresql://platform_app:${PLATFORM_APP_DB_PASSWORD:-}@postgres:5432/$scratch_db" \
    compose run --rm --no-deps -e DATABASE_URL api sh -ec '
      node apps/api/dist/main.js &
      pid=$!
      trap "kill $pid 2>/dev/null || true" EXIT
      i=0
      while [ $i -lt 30 ]; do
        if node -e "fetch(\"http://127.0.0.1:3001/health/live\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then
          exit 0
        fi
        kill -0 $pid 2>/dev/null || exit 1
        i=$((i + 1))
        sleep 2
      done
      exit 1
    ' || die "API boot check against scratch failed"
  boot_result=passed
  log "ok       API boots and answers /health/live against restored scratch"
fi

drill_end=$(epoch_now)
rto_seconds=$((drill_end - drill_start))

# RPO exposure: age of the backup at drill time (how much data a restore
# of this backup would lose). Parsed from the manifest when available.
rpo_note="unknown (manifest has no parseable created_at)"
if [ -n "$created_at" ]; then
  created_epoch=$(date -u -d "$created_at" +%s 2>/dev/null || printf '')
  if [ -n "$created_epoch" ]; then
    rpo_note="$((drill_start - created_epoch))s (backup age at drill start)"
  fi
fi

mkdir -p "$OPS_STATE_DIR/restore-drills"
report="$OPS_STATE_DIR/restore-drills/$(utc_stamp).md"
cat >"$report" <<EOF
# Restore drill report

- drilled_at: $(utc_now)
- backup_dir: $backup_dir
- backup_id: ${backup_id:-unknown}
- backup_created_at: ${created_at:-unknown}
- scratch_db: $scratch_db (dropped after drill: $([ "$keep" = "1" ] && printf no || printf yes))
- checksum + pg_restore --list verification: passed
- pg_restore into scratch: passed
- tracked migrator against scratch: passed
- migration ledger: $ledger_count recorded, max $ledger_max (repo: $repo_migrations)
- row counts:$row_counts
- API boot check against scratch: $boot_result
- measured RTO (drill start to verified scratch): ${rto_seconds}s
- RPO exposure of this backup: $rpo_note
- targets: RPO <= 24h with daily backups (<= 1h once offsite + more frequent
  backups are configured); RTO <= 4h for full-host DR. See
  docs/DEPLOYMENT_AND_DR.md. A drill that misses a target is recorded
  here honestly, not rounded down.
EOF
chmod 600 "$report"
log "Restore drill PASSED in ${rto_seconds}s. Report: $report"
