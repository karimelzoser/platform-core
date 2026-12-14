#!/usr/bin/env sh
# Scheduled production backup (queue item 22).
#
# One run produces one timestamped directory under BACKUP_DIR containing:
#   platform.dump / keycloak.dump / temporal.dump / temporal_visibility.dump
#     (pg_dump custom format, owners/ACLs preserved)
#   globals.sql          (pg_dumpall --globals-only: roles for full DR)
#   platform-media.tar.gz (local media volume, when present)
#   manifest.txt         (provenance: time, git SHA, image tag, ledger state)
#   SHA256SUMS           (checksums of every artifact above)
# Artifacts are optionally encrypted (age/gpg) and copied offsite
# (rclone/scp/rsync). The observability backup marker is touched ONLY after
# dump + verification + encryption + offsite all succeed, so
# platform_backup_age_seconds / PlatformBackupStale mean "a verified,
# copied backup exists", not "a script ran".
#
# Honest defaults: encryption off and offsite unset are allowed but logged
# loudly on every run. A local-only plaintext backup is not DR.
#
# Usage: scripts/vps/backup.sh [--dry-run]
# Env:   BACKUP_DIR, BACKUP_RETENTION_DAYS (14), BACKUP_RETENTION_MIN_KEEP (3),
#        BACKUP_ENCRYPTION=none|age|gpg, BACKUP_AGE_RECIPIENT[_FILE],
#        BACKUP_GPG_RECIPIENT, BACKUP_OFFSITE_TARGET, BACKUP_OFFSITE_CMD,
#        BACKUP_MARKER_FILE_HOST, PLATFORM_EXPECTED_HOSTNAME/DB_NAME guards.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=ops-lib.sh
. "$SCRIPT_DIR/ops-lib.sh"

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h | --help)
      log "Usage: $0 [--dry-run]"
      exit 0
      ;;
    *) die "Unknown argument: $arg" ;;
  esac
done
export DRY_RUN

load_env_file
resolve_ops_paths
guard_hostname
guard_production_db

encryption=${BACKUP_ENCRYPTION:-none}
case "$encryption" in
  none)
    warn "BACKUP_ENCRYPTION=none: artifacts will be plaintext (mode 0600). Configure age/gpg before real customer data."
    ;;
  age)
    require_command age
    if [ -z "${BACKUP_AGE_RECIPIENT:-}" ] && [ -z "${BACKUP_AGE_RECIPIENT_FILE:-}" ]; then
      die "BACKUP_ENCRYPTION=age requires BACKUP_AGE_RECIPIENT or BACKUP_AGE_RECIPIENT_FILE (public recipient only; the identity/key never lives in this repo or env file)."
    fi
    ;;
  gpg)
    require_command gpg
    [ -n "${BACKUP_GPG_RECIPIENT:-}" ] || die "BACKUP_ENCRYPTION=gpg requires BACKUP_GPG_RECIPIENT."
    ;;
  *) die "BACKUP_ENCRYPTION must be none|age|gpg" ;;
esac

offsite_cmd=${BACKUP_OFFSITE_CMD:-rclone}
if [ -n "${BACKUP_OFFSITE_TARGET:-}" ]; then
  case "$offsite_cmd" in
    rclone | scp | rsync) require_command "$offsite_cmd" ;;
    *) die "BACKUP_OFFSITE_CMD must be rclone|scp|rsync" ;;
  esac
else
  warn "BACKUP_OFFSITE_TARGET unset: offsite copy DISABLED. This backup will exist only on this host; that is not disaster recovery."
fi

stamp=$(utc_stamp)
backup_id=$stamp
target="$BACKUP_DIR/$stamp"
partial="$BACKUP_DIR/.partial-$stamp"

if [ "$DRY_RUN" = "1" ]; then
  log "Dry run: would create backup $target"
  log "+ pg_dump custom format: platform keycloak temporal temporal_visibility (+ globals, media volume)"
  log "+ verify each dump with pg_restore --list, write SHA256SUMS"
  if [ -n "${BACKUP_OFFSITE_TARGET:-}" ]; then
    log "+ encryption: $encryption; offsite: $offsite_cmd to configured target"
  else
    log "+ encryption: $encryption; offsite: disabled"
  fi
  log "+ touch marker $BACKUP_MARKER_FILE_HOST only after every step succeeds"
  log "+ prune backups older than ${BACKUP_RETENTION_DAYS:-14} days, always keeping newest ${BACKUP_RETENTION_MIN_KEEP:-3}"
  exit 0
fi

require_command "$DOCKER_BIN"
mkdir -p "$BACKUP_DIR" "$OPS_STATE_DIR"
chmod 700 "$BACKUP_DIR" "$OPS_STATE_DIR"

# One backup at a time; a stale lock means a previous run died mid-backup.
lock_dir="$BACKUP_DIR/.backup.lock"
if ! mkdir "$lock_dir" 2>/dev/null; then
  die "Another backup appears to be running (lock $lock_dir). If no backup is running, remove the lock directory and retry."
fi
backup_ok=0
cleanup() {
  rm -rf "$lock_dir"
  if [ "$backup_ok" != "1" ] && [ -d "$partial" ] && [ "${BACKUP_KEEP_PARTIAL:-0}" != "1" ]; then
    rm -rf "$partial"
  fi
}
trap cleanup EXIT INT TERM

attempts=0
while [ -e "$target" ] && [ "$attempts" -lt 5 ]; do
  sleep 1
  stamp=$(utc_stamp)
  backup_id=$stamp
  target="$BACKUP_DIR/$stamp"
  partial="$BACKUP_DIR/.partial-$stamp"
  attempts=$((attempts + 1))
done
[ ! -e "$target" ] || die "Backup target already exists: $target"
mkdir -p "$partial"
chmod 700 "$partial"

# Ledger state for the manifest / restore-drill expectations. Best effort:
# a legacy pre-tracking database has an empty ledger, which is recorded
# honestly instead of failing the backup.
ledger_count=unknown
ledger_max=unknown
if ledger=$(pg_psql "$PLATFORM_DB_NAME" -tAc \
  "SELECT count(*) || ' ' || coalesce(max(version),'none') FROM platform.schema_migrations;" 2>/dev/null); then
  ledger_count=$(printf '%s' "$ledger" | awk '{print $1}')
  ledger_max=$(printf '%s' "$ledger" | awk '{print $2}')
fi

for database in platform keycloak temporal temporal_visibility; do
  log "Backing up $database..."
  # Owners/ACLs preserved: clean-install bootstrap recreates roles, and
  # keeping owners/grants makes Keycloak/Temporal/platform_app usable
  # immediately after restore.
  PGPASSWORD=${POSTGRES_ADMIN_PASSWORD:-} compose exec -T -e PGPASSWORD postgres \
    pg_dump -U platform_admin -d "$database" --format=custom >"$partial/${database}.dump"
  [ -s "$partial/${database}.dump" ] || die "pg_dump produced an empty file for $database"
  # Verify the dump is readable before anything else happens to it.
  PGPASSWORD=${POSTGRES_ADMIN_PASSWORD:-} compose exec -T -e PGPASSWORD postgres \
    pg_restore --list <"$partial/${database}.dump" >/dev/null \
    || die "pg_restore --list failed for $database.dump; backup aborted, marker untouched"
  log "ok       $database.dump verified (pg_restore --list)"
done

PGPASSWORD=${POSTGRES_ADMIN_PASSWORD:-} compose exec -T -e PGPASSWORD postgres \
  pg_dumpall -U platform_admin --globals-only >"$partial/globals.sql"
[ -s "$partial/globals.sql" ] || die "pg_dumpall --globals-only produced an empty file"
log "ok       globals.sql"

media_volume=${PLATFORM_MEDIA_VOLUME:-preneura-vps_platform_media}
media_included=no
if "$DOCKER_BIN" volume inspect "$media_volume" >/dev/null 2>&1; then
  "$DOCKER_BIN" run --rm \
    -v "${media_volume}:/data:ro" \
    -v "${partial}:/backup" \
    alpine:3.22 sh -ec 'cd /data && tar -czf /backup/platform-media.tar.gz .'
  media_included=yes
  log "ok       platform-media.tar.gz"
else
  warn "media volume $media_volume not found; backup contains databases only."
fi

git_sha=$("$GIT_BIN" -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || printf unknown)
if [ -n "${BACKUP_OFFSITE_TARGET:-}" ]; then offsite_state=enabled; else offsite_state=disabled; fi
cat >"$partial/manifest.txt" <<EOF
backup_id=$backup_id
created_at=$(utc_now)
git_sha=$git_sha
image_tag=${PLATFORM_IMAGE_TAG:-unknown}
platform_domain=${PLATFORM_DOMAIN:-unknown}
databases=platform,keycloak,temporal,temporal_visibility
globals=yes
media_included=$media_included
encryption=$encryption
offsite=$offsite_state
migration_ledger_count=$ledger_count
migration_ledger_max=$ledger_max
EOF

# Encrypt artifacts in place; plaintext is removed only after the encrypted
# file exists and is non-empty. Checksums below cover the final artifacts.
if [ "$encryption" != "none" ]; then
  for file in "$partial"/*.dump "$partial"/globals.sql "$partial"/platform-media.tar.gz; do
    [ -f "$file" ] || continue
    case "$encryption" in
      age)
        if [ -n "${BACKUP_AGE_RECIPIENT_FILE:-}" ]; then
          age --encrypt --recipients-file "$BACKUP_AGE_RECIPIENT_FILE" --output "$file.age" "$file"
        else
          age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" --output "$file.age" "$file"
        fi
        ;;
      gpg)
        gpg --batch --yes --trust-model always --encrypt \
          --recipient "$BACKUP_GPG_RECIPIENT" --output "$file.gpg" "$file"
        ;;
    esac
    [ -s "$file.$encryption" ] || die "Encryption produced no output for $file"
    rm -f "$file"
  done
  log "ok       artifacts encrypted ($encryption)"
fi

chmod 600 "$partial"/*
(
  cd "$partial"
  : >SHA256SUMS.tmp
  for artifact in *; do
    [ "$artifact" = "SHA256SUMS" ] && continue
    [ "$artifact" = "SHA256SUMS.tmp" ] && continue
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum -- "$artifact" >>SHA256SUMS.tmp
    else
      shasum -a 256 -- "$artifact" >>SHA256SUMS.tmp
    fi
  done
  mv SHA256SUMS.tmp SHA256SUMS
  chmod 600 SHA256SUMS
)
log "ok       SHA256SUMS written"

mv "$partial" "$target"
backup_ok=1
log "Backup created: $target"

# Offsite copy. Failure here fails the run and the marker is NOT touched:
# the alert must keep firing until a copy exists off this host.
if [ -n "${BACKUP_OFFSITE_TARGET:-}" ]; then
  log "Copying backup offsite via $offsite_cmd..."
  case "$offsite_cmd" in
    rclone) rclone copy "$target" "$BACKUP_OFFSITE_TARGET/$backup_id" ;;
    scp) scp -r "$target" "$BACKUP_OFFSITE_TARGET/" ;;
    rsync) rsync -a "$target" "$BACKUP_OFFSITE_TARGET/" ;;
  esac
  log "ok       offsite copy complete"
fi

# Marker last: it is the observability proof of a verified backup.
mkdir -p "$(dirname -- "$BACKUP_MARKER_FILE_HOST")"
printf 'backup_id=%s\ncompleted_at=%s\n' "$backup_id" "$(utc_now)" >"$BACKUP_MARKER_FILE_HOST.tmp"
mv "$BACKUP_MARKER_FILE_HOST.tmp" "$BACKUP_MARKER_FILE_HOST"
log "ok       backup marker updated: $BACKUP_MARKER_FILE_HOST"

# Retention: prune timestamped backup dirs older than the window, but never
# below the minimum keep count and never the backup just created.
retention_days=${BACKUP_RETENTION_DAYS:-14}
min_keep=${BACKUP_RETENTION_MIN_KEEP:-3}
total=$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '20*T*Z' | wc -l | tr -d ' ')
if [ "$total" -gt "$min_keep" ]; then
  find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '20*T*Z' \
    -mtime "+$retention_days" ! -name "$backup_id" -print |
    sort |
    while IFS= read -r old; do
      remaining=$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '20*T*Z' | wc -l | tr -d ' ')
      if [ "$remaining" -gt "$min_keep" ]; then
        log "Pruning old backup: $old"
        rm -rf "$old"
      fi
    done
fi

log "Backup completed: $target"
