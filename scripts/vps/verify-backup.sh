#!/usr/bin/env sh
# Verify a backup directory: SHA256SUMS integrity plus pg_restore --list
# readability of every database dump. Encrypted artifacts are decrypted to
# a temp file first (age identity / gpg keyring supplied by the operator;
# keys are never read from the repo or the env file).
#
# Usage: scripts/vps/verify-backup.sh /path/to/backup [--checksums-only]
# Exit:  0 = verified, 1 = verification failed.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=ops-lib.sh
. "$SCRIPT_DIR/ops-lib.sh"

backup_dir=${1:-}
checksums_only=0
[ "${2:-}" = "--checksums-only" ] && checksums_only=1
if [ -z "$backup_dir" ] || [ ! -d "$backup_dir" ]; then
  printf 'Usage: %s /path/to/backup [--checksums-only]\n' "$0" >&2
  exit 2
fi

load_env_file
resolve_ops_paths

[ -f "$backup_dir/SHA256SUMS" ] || die "Backup has no SHA256SUMS: $backup_dir (pre-item-22 backup or incomplete copy; treat as unverified)"
[ -f "$backup_dir/manifest.txt" ] || warn "Backup has no manifest.txt (provenance unknown)."

log "Verifying checksums in $backup_dir ..."
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$backup_dir" && sha256sum -c SHA256SUMS) || die "Checksum verification FAILED for $backup_dir"
else
  (cd "$backup_dir" && shasum -a 256 -c SHA256SUMS) || die "Checksum verification FAILED for $backup_dir"
fi
log "ok       SHA256SUMS"

if [ "$checksums_only" = "1" ]; then
  log "Backup checksums verified (dump readability not checked: --checksums-only)."
  exit 0
fi

require_command "$DOCKER_BIN"
tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT INT TERM

# decrypt_to SOURCE DEST: plaintext copy, or the source itself when plain.
decrypt_to() {
  case "$1" in
    *.age)
      require_command age
      [ -n "${BACKUP_AGE_IDENTITY_FILE:-}" ] ||
        die "Encrypted backup: set BACKUP_AGE_IDENTITY_FILE to the age identity file (operator-held, never committed) or use --checksums-only."
      age --decrypt --identity "$BACKUP_AGE_IDENTITY_FILE" --output "$2" "$1"
      ;;
    *.gpg)
      require_command gpg
      gpg --batch --yes --decrypt --output "$2" "$1"
      ;;
    *)
      cp "$1" "$2"
      ;;
  esac
}

for database in platform keycloak temporal temporal_visibility; do
  dump=""
  for candidate in "$backup_dir/${database}.dump" "$backup_dir/${database}.dump.age" "$backup_dir/${database}.dump.gpg"; do
    if [ -f "$candidate" ]; then
      dump=$candidate
      break
    fi
  done
  [ -n "$dump" ] || die "Backup is missing ${database}.dump[.age|.gpg]"
  decrypt_to "$dump" "$tmp_dir/${database}.dump"
  PGPASSWORD=${POSTGRES_ADMIN_PASSWORD:-} compose exec -T -e PGPASSWORD postgres \
    pg_restore --list <"$tmp_dir/${database}.dump" >/dev/null \
    || die "pg_restore --list failed for ${database}.dump: backup is not readable"
  log "ok       ${database}.dump readable (pg_restore --list)"
done

log "Backup verified: $backup_dir"
