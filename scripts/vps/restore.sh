#!/usr/bin/env sh
# Destructive production restore (queue item 22). Replaces the platform,
# Keycloak and Temporal databases (and local media) with a verified backup.
#
# Prefer scripts/vps/restore-drill.sh first: it proves the backup restores
# into a scratch database without touching production. This script is the
# last-resort path when production data itself must be replaced.
#
# Usage: scripts/vps/restore.sh /path/to/backup \
#          --yes-i-understand-this-replaces-data [--dry-run]
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=ops-lib.sh
. "$SCRIPT_DIR/ops-lib.sh"

backup_dir=${1:-}
confirmation=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --yes-i-understand-this-replaces-data) confirmation=$arg ;;
  esac
done
export DRY_RUN
if [ -z "$backup_dir" ] || [ ! -d "$backup_dir" ]; then
  printf 'Usage: %s /path/to/backup --yes-i-understand-this-replaces-data [--dry-run]\n' "$0" >&2
  exit 2
fi

load_env_file
resolve_ops_paths
guard_hostname
guard_production_db

# Every required artifact must exist (plain or encrypted) before anything
# is stopped.
for database in platform keycloak temporal temporal_visibility; do
  found=0
  for candidate in "$backup_dir/${database}.dump" "$backup_dir/${database}.dump.age" "$backup_dir/${database}.dump.gpg"; do
    [ -f "$candidate" ] && found=1
  done
  [ "$found" = "1" ] || die "Backup is missing ${database}.dump[.age|.gpg]"
done

if [ "$DRY_RUN" = "1" ]; then
  log "Dry run plan (nothing executed):"
  log "+ verify-backup.sh $backup_dir"
  log "+ stop web api worker ai-gateway keycloak temporal (caddy only if edge=caddy)"
  log "+ apply globals.sql (roles; best effort, existing roles kept)"
  log "+ drop + recreate + pg_restore: platform keycloak temporal temporal_visibility"
  log "+ restore media volume when present; restart stack; smoke.sh"
  exit 0
fi

if [ "$confirmation" != '--yes-i-understand-this-replaces-data' ]; then
  printf 'Restore is destructive. Re-run with --yes-i-understand-this-replaces-data.\n' >&2
  exit 2
fi

require_command "$DOCKER_BIN"

# Never restore an unverified backup over production.
"$SCRIPT_DIR/verify-backup.sh" "$backup_dir"

tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT INT TERM
decrypt_to() {
  case "$1" in
    *.age)
      require_command age
      [ -n "${BACKUP_AGE_IDENTITY_FILE:-}" ] || die "Set BACKUP_AGE_IDENTITY_FILE to decrypt this backup."
      age --decrypt --identity "$BACKUP_AGE_IDENTITY_FILE" --output "$2" "$1"
      ;;
    *.gpg)
      require_command gpg
      gpg --batch --yes --decrypt --output "$2" "$1"
      ;;
    *) cp "$1" "$2" ;;
  esac
}
for database in platform keycloak temporal temporal_visibility; do
  for candidate in "$backup_dir/${database}.dump" "$backup_dir/${database}.dump.age" "$backup_dir/${database}.dump.gpg"; do
    if [ -f "$candidate" ]; then
      decrypt_to "$candidate" "$tmp_dir/${database}.dump"
      break
    fi
  done
done
for candidate in "$backup_dir/globals.sql" "$backup_dir/globals.sql.age" "$backup_dir/globals.sql.gpg"; do
  if [ -f "$candidate" ]; then
    decrypt_to "$candidate" "$tmp_dir/globals.sql"
    break
  fi
done
for candidate in "$backup_dir/platform-media.tar.gz" "$backup_dir/platform-media.tar.gz.age" "$backup_dir/platform-media.tar.gz.gpg"; do
  if [ -f "$candidate" ]; then
    decrypt_to "$candidate" "$tmp_dir/platform-media.tar.gz"
    break
  fi
done

log "Stopping application and orchestration services..."
if [ "$DEPLOY_EDGE" = "caddy" ]; then
  compose stop caddy web api worker ai-gateway keycloak temporal || true
else
  compose stop web api worker ai-gateway keycloak temporal || true
fi

# Roles first (full-cluster DR). Existing roles error individually; that is
# expected on a same-cluster restore, so this step is best effort and the
# per-database restores below remain the hard gate.
if [ -f "$tmp_dir/globals.sql" ]; then
  log "Applying globals.sql (roles)..."
  PGPASSWORD=${POSTGRES_ADMIN_PASSWORD:-} compose exec -T -e PGPASSWORD postgres \
    psql -U platform_admin -d postgres -v ON_ERROR_STOP=0 <"$tmp_dir/globals.sql" >/dev/null 2>&1 \
    || warn "globals.sql applied with errors (normal when roles already exist); continuing."
fi

for database in platform keycloak temporal temporal_visibility; do
  log "Restoring $database..."
  owner=$database
  case "$database" in
    platform) owner=platform_admin ;;
    temporal_visibility) owner=temporal ;;
  esac
  pg_psql postgres \
    -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${database}' AND pid <> pg_backend_pid();" >/dev/null
  pg_psql postgres \
    -c "DROP DATABASE IF EXISTS ${database} WITH (FORCE);" \
    -c "CREATE DATABASE ${database} OWNER ${owner};" >/dev/null
  PGPASSWORD=${POSTGRES_ADMIN_PASSWORD:-} compose exec -T -e PGPASSWORD postgres \
    pg_restore -U platform_admin -d "$database" --exit-on-error <"$tmp_dir/${database}.dump"
done

if [ -f "$tmp_dir/platform-media.tar.gz" ]; then
  media_volume=${PLATFORM_MEDIA_VOLUME:-preneura-vps_platform_media}
  "$DOCKER_BIN" run --rm \
    -v "${media_volume}:/data" \
    -v "${tmp_dir}:/backup:ro" \
    alpine:3.22 sh -ec 'rm -rf /data/* /data/.[!.]* /data/..?* 2>/dev/null || true; tar -xzf /backup/platform-media.tar.gz -C /data'
  log "ok       media volume restored"
fi

log "Restarting stack..."
# Migrator runs as part of api/worker depends_on: a backup older than the
# deployed code is migrated forward on boot; a newer backup aborts loudly.
if [ "$DEPLOY_EDGE" = "caddy" ]; then
  compose up -d temporal keycloak api worker ai-gateway web caddy
  smoke_mode=public
else
  compose up -d temporal keycloak api worker ai-gateway web
  smoke_mode=local
fi
SMOKE_MODE=$smoke_mode "$SCRIPT_DIR/smoke.sh"
log "Restore completed and smoke checks passed."
