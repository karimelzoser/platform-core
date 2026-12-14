#!/usr/bin/env sh
# Production preflight: verify the environment is complete and the host is
# the intended target BEFORE any deploy/backup/restore touches anything.
# Read-only. Never prints secret values, only variable names and verdicts.
#
# Usage: scripts/vps/preflight.sh [--skip-docker] [--allow-dirty]
# Exit:  0 = safe to proceed, 1 = at least one hard check failed.
# Warnings (public DNS still pending, offsite/encryption unconfigured)
# do not fail preflight but are printed loudly: they are real DR gaps.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=ops-lib.sh
. "$SCRIPT_DIR/ops-lib.sh"

skip_docker=0
allow_dirty=0
for arg in "$@"; do
  case "$arg" in
    --skip-docker) skip_docker=1 ;;
    --allow-dirty) allow_dirty=1 ;;
    -h | --help)
      log "Usage: $0 [--skip-docker] [--allow-dirty]"
      exit 0
      ;;
    *) die "Unknown argument: $arg" ;;
  esac
done

load_env_file
resolve_ops_paths

log "== Preflight: environment completeness (names only, values never printed) =="

# Runtime mode: production only, fixtures off. A deploy that forgets these
# must stop here, not boot a development-flavoured stack.
if [ "${APP_ENV:-}" != "production" ]; then
  printf 'FAIL     APP_ENV must be "production" (got "%s")\n' "${APP_ENV:-unset}" >&2
  OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
else
  log "ok       APP_ENV=production"
fi
if [ "${ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES:-false}" = "true" ]; then
  printf 'FAIL     ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES must not be true in production\n' >&2
  OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
else
  log "ok       development connector fixtures disabled"
fi

# Secrets: generated, >=32 chars. Includes the queue-item-20/15 additions:
# METRICS_TOKEN (protected /metrics), the developer webhook signing master
# (secret://env/developer/webhook-signing-master), and the AI gateway
# service token. install.sh seeds all of them when left as CHANGE_ME.
for name in \
  POSTGRES_ADMIN_PASSWORD \
  PLATFORM_MIGRATOR_DB_PASSWORD \
  PLATFORM_APP_DB_PASSWORD \
  KEYCLOAK_DB_PASSWORD \
  TEMPORAL_DB_PASSWORD \
  VALKEY_PASSWORD \
  NATS_PASSWORD \
  KEYCLOAK_ADMIN_PASSWORD \
  AI_GATEWAY_SERVICE_TOKEN \
  METRICS_TOKEN \
  PLATFORM_SECRET_DEVELOPER_WEBHOOK_SIGNING_MASTER; do
  check_secret "$name" 32
done

# Domains: required for the public edge. While DNS is still pending and the
# edge is external (Traefik/loopback), placeholder domains are a loud
# warning, not a blocker for a loopback-only deploy; with DEPLOY_EDGE=caddy
# they are fatal because Caddy would try to issue certificates for them.
for name in PLATFORM_DOMAIN API_DOMAIN AUTH_DOMAIN ACME_EMAIL; do
  value=$(env_value "$name")
  if is_placeholder "$value"; then
    if [ "$DEPLOY_EDGE" = "caddy" ] || [ "${PREFLIGHT_REQUIRE_PUBLIC_DOMAINS:-0}" = "1" ]; then
      printf 'MISSING  %s (real public value required for this edge)\n' "$name" >&2
      OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
    else
      warn "$name is still a placeholder: public DNS/TLS is NOT ready. Loopback deploy may proceed; public launch may not."
    fi
  else
    printf 'ok       %s\n' "$name"
  fi
done

case "$DEPLOY_EDGE" in
  external | caddy | none) log "ok       DEPLOY_EDGE=$DEPLOY_EDGE" ;;
  *)
    printf 'FAIL     DEPLOY_EDGE must be external|caddy|none (got "%s")\n' "$DEPLOY_EDGE" >&2
    OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
    ;;
esac

# DR posture warnings: honest gaps, never silently OK.
if [ -z "${BACKUP_OFFSITE_TARGET:-}" ]; then
  warn "BACKUP_OFFSITE_TARGET is unset: backups stay on this host only. That is not disaster recovery (docs/DEPLOYMENT_AND_DR.md)."
else
  log "ok       offsite backup target configured"
fi
case "${BACKUP_ENCRYPTION:-none}" in
  none) warn "BACKUP_ENCRYPTION=none: backup artifacts are plaintext at rest (mode 0600). Configure age/gpg before real customer data." ;;
  age | gpg) log "ok       backup encryption: $BACKUP_ENCRYPTION" ;;
  *)
    printf 'FAIL     BACKUP_ENCRYPTION must be none|age|gpg\n' >&2
    OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
    ;;
esac

log "== Preflight: target guards =="
guard_hostname
guard_production_db

# Env file permissions: it holds every production secret.
perms=$(stat -c '%a' "$ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ENV_FILE" 2>/dev/null || echo unknown)
if [ "$perms" != "600" ] && [ "$perms" != "unknown" ]; then
  warn "env file mode is $perms, expected 600: chmod 600 $ENV_FILE"
fi

# Disk headroom for images + a fresh backup.
min_free_gb=${PLATFORM_MIN_FREE_GB:-5}
check_dir=$BACKUP_DIR
[ -d "$check_dir" ] || check_dir=$VPS_DIR
free_kb=$(df -Pk "$check_dir" 2>/dev/null | awk 'NR==2 {print $4}')
if [ -n "${free_kb:-}" ]; then
  free_gb=$((free_kb / 1024 / 1024))
  if [ "$free_gb" -lt "$min_free_gb" ]; then
    printf 'FAIL     only %s GiB free on %s (need >= %s GiB for images + backup)\n' "$free_gb" "$check_dir" "$min_free_gb" >&2
    OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
  else
    log "ok       disk headroom (${free_gb} GiB free, need >= ${min_free_gb})"
  fi
fi

# Migration files: 0001-0003 are checksum-pinned; verify before deploy.
if [ -f "$REPO_ROOT/migrations/SHA256SUMS" ]; then
  # SHA256SUMS records absolute paths from the baseline machine; verify by
  # basename against this checkout, exactly like the tracked migrator.
  pinned_ok=1
  while read -r expected pinned_path; do
    [ -n "$expected" ] || continue
    pinned_file="$REPO_ROOT/migrations/$(basename -- "$pinned_path")"
    if [ ! -f "$pinned_file" ] || [ "$(sha256_file "$pinned_file")" != "$expected" ]; then
      pinned_ok=0
    fi
  done <"$REPO_ROOT/migrations/SHA256SUMS"
  if [ "$pinned_ok" = "1" ]; then
    log "ok       pinned migration checksums (0001-0003)"
  else
    printf 'FAIL     migrations/SHA256SUMS verification failed: applied migrations must never be edited\n' >&2
    OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
  fi
fi
migration_count=$(ls "$REPO_ROOT"/migrations/[0-9]*.sql 2>/dev/null | wc -l | tr -d ' ')
log "ok       $migration_count migration files in repo"

# Git state: deploy checks out an exact ref; a dirty tree makes the
# deployed revision unprovable.
if command -v "$GIT_BIN" >/dev/null 2>&1 && "$GIT_BIN" -C "$REPO_ROOT" rev-parse HEAD >/dev/null 2>&1; then
  head_sha=$("$GIT_BIN" -C "$REPO_ROOT" rev-parse HEAD)
  log "ok       git HEAD $head_sha"
  if [ -n "$("$GIT_BIN" -C "$REPO_ROOT" status --porcelain 2>/dev/null)" ]; then
    if [ "$allow_dirty" = "1" ]; then
      warn "git working tree is dirty (--allow-dirty): deployed revision will not be provable."
    else
      printf 'FAIL     git working tree is dirty; commit/stash before deploying an exact revision\n' >&2
      OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
    fi
  fi
fi

if [ "$skip_docker" = "0" ]; then
  require_command "$DOCKER_BIN"
  if "$DOCKER_BIN" compose version >/dev/null 2>&1; then
    log "ok       docker compose available"
  else
    printf 'FAIL     docker compose v2 not available\n' >&2
    OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
  fi
  if compose config --quiet >/dev/null 2>&1; then
    log "ok       compose configuration renders (edge=$DEPLOY_EDGE)"
  else
    printf 'FAIL     compose configuration does not render; run: docker compose --env-file %s -f %s config\n' "$ENV_FILE" "$COMPOSE_FILE" >&2
    OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
  fi
else
  warn "docker checks skipped (--skip-docker)"
fi

if [ "$OPS_CHECK_FAILURES" -gt 0 ]; then
  printf 'Preflight FAILED with %s hard check(s). Nothing was changed.\n' "$OPS_CHECK_FAILURES" >&2
  exit 1
fi
log "Preflight passed."
