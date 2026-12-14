#!/usr/bin/env sh
# Canonical production deploy (queue item 22). One safe procedure:
#
#   preflight -> backup (verified) -> checkout exact ref -> tag images by
#   commit SHA -> build platform services only -> tracked migrator ->
#   recreate api/worker/ai-gateway/web only -> health/readiness -> smoke
#
# Infrastructure (postgres/valkey/nats/temporal/keycloak/opa) and the
# existing Traefik/n8n stack are never recreated or modified by a deploy.
# With DEPLOY_EDGE=external (production default) Caddy is not started:
# Traefik owns 80/443 and web/api publish on loopback 3300/3301 only.
#
# Migrations are forward-only. If smoke fails after migrations ran, this
# script stops and prints the rollback command; it never auto-restores a
# database. Image rollback is scripts/vps/rollback.sh; schema recovery is
# the verified pre-deploy backup via scripts/vps/restore.sh.
#
# Usage: scripts/vps/deploy.sh <git-ref> [--dry-run]
#        scripts/vps/deploy.sh --dry-run <git-ref>
# Idempotent: re-running the same ref rebuilds the same image tag, the
# tracked migrator no-ops, and compose recreates only changed services.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=ops-lib.sh
. "$SCRIPT_DIR/ops-lib.sh"

ref=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h | --help)
      log "Usage: $0 <git-ref> [--dry-run]"
      exit 0
      ;;
    -*) die "Unknown argument: $arg" ;;
    *)
      [ -z "$ref" ] || die "Exactly one git ref expected."
      ref=$arg
      ;;
  esac
done
export DRY_RUN
[ -n "$ref" ] || die "Usage: $0 <git-ref> [--dry-run]  (prefer an immutable tag or full SHA)"

load_env_file
resolve_ops_paths
guard_hostname
guard_production_db

current_sha=$("$GIT_BIN" -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || printf unknown)
current_tag=${PLATFORM_IMAGE_TAG:-unknown}
log "Current revision: $current_sha (image tag: $current_tag)"
log "Target ref:       $ref"
log "Edge mode:        $DEPLOY_EDGE"

# 1. Preflight (read-only; also runs in dry-run so the plan is honest).
log "== Step 1/7: preflight =="
if [ "$DRY_RUN" = "1" ]; then
  "$SCRIPT_DIR/preflight.sh" --skip-docker
else
  "$SCRIPT_DIR/preflight.sh"
fi

if [ "$DRY_RUN" = "1" ]; then
  log "== Dry run plan (nothing below is executed) =="
  log "+ backup.sh (verified backup + marker; deploy never skips this)"
  log "+ git fetch --tags origin && git checkout --detach $ref"
  log "+ set PLATFORM_IMAGE_TAG=<target-sha-12> in env file"
  log "+ render Keycloak realm, compose config --quiet"
  log "+ compose build migrate api worker ai-gateway web   (platform only)"
  log "+ compose up --abort-on-container-exit migrate     (tracked migrator)"
  if [ "$DEPLOY_EDGE" = "caddy" ]; then
    log "+ compose up -d api worker ai-gateway web caddy"
  else
    log "+ compose up -d api worker ai-gateway web          (no caddy: Traefik owns 80/443)"
  fi
  log "+ wait web/api health+readiness, then smoke.sh"
  log "+ record deploy state for rollback.sh"
  exit 0
fi

require_command "$DOCKER_BIN"
require_command "$GIT_BIN"
require_command curl

# 2. Verified backup first. No flag skips this in production.
log "== Step 2/7: pre-deploy backup =="
"$SCRIPT_DIR/backup.sh"
backup_id=$(sed -n 's/^backup_id=//p' "$BACKUP_MARKER_FILE_HOST" 2>/dev/null | head -n 1)
log "Pre-deploy backup: ${backup_id:-unknown} (restore path: scripts/vps/restore.sh $BACKUP_DIR/${backup_id:-<id>})"

# 3. Exact revision. Dirty tree was already refused by preflight.
log "== Step 3/7: checkout exact revision =="
"$GIT_BIN" -C "$REPO_ROOT" fetch --tags origin
"$GIT_BIN" -C "$REPO_ROOT" checkout --detach "$ref"
target_sha=$("$GIT_BIN" -C "$REPO_ROOT" rev-parse HEAD)
target_tag=$(printf '%s' "$target_sha" | cut -c1-12)
log "Target revision: $target_sha (image tag: $target_tag)"
if [ "$target_sha" = "$current_sha" ]; then
  log "Target equals current revision: continuing as an idempotent redeploy."
fi
replace_env_value PLATFORM_IMAGE_TAG "$target_tag"

# Record provenance before changing containers, so rollback always knows
# where it came from even if a later step dies.
mkdir -p "$OPS_STATE_DIR"
chmod 700 "$OPS_STATE_DIR"
cat >"$OPS_STATE_DIR/deploy-state.env" <<EOF
previous_sha=$current_sha
previous_tag=$current_tag
deployed_sha=$target_sha
deployed_tag=$target_tag
pre_deploy_backup_id=${backup_id:-unknown}
deploy_started_at=$(utc_now)
EOF
chmod 600 "$OPS_STATE_DIR/deploy-state.env"

# Keycloak realm render (same as install.sh; origin follows PLATFORM_DOMAIN).
if command -v envsubst >/dev/null 2>&1 && [ -f "$VPS_DIR/keycloak-realm.template.json" ]; then
  mkdir -p "$VPS_DIR/rendered"
  chmod 700 "$VPS_DIR/rendered"
  PLATFORM_ORIGIN="https://${PLATFORM_DOMAIN:-localhost}" \
    envsubst '$PLATFORM_ORIGIN' <"$VPS_DIR/keycloak-realm.template.json" >"$VPS_DIR/rendered/keycloak-realm.json"
  chmod 600 "$VPS_DIR/rendered/keycloak-realm.json"
fi
compose config --quiet
log "ok       compose configuration renders"

# 4. Build platform services only. Never rebuild/recreate infrastructure.
log "== Step 4/7: build platform images (tag $target_tag) =="
compose build migrate api worker ai-gateway web

# 5. Tracked, idempotent migrator (baselines the legacy 0001-0047 ledger
#    on first run; see scripts/vps/apply-migrations.sh).
log "== Step 5/7: migrations =="
compose up --abort-on-container-exit migrate

# 6. Recreate application services only.
log "== Step 6/7: recreate application services =="
if [ "$DEPLOY_EDGE" = "caddy" ]; then
  compose up -d --remove-orphans api worker ai-gateway web caddy
else
  compose up -d --remove-orphans api worker ai-gateway web
fi

# 7. Health, readiness, smoke. Failure stops here with rollback guidance;
#    the database is never auto-restored.
log "== Step 7/7: health, readiness, smoke =="
if [ "$DEPLOY_EDGE" = "caddy" ]; then
  web_health="https://${PLATFORM_DOMAIN}/health"
  api_ready="https://${API_DOMAIN}/health/ready"
  smoke_mode=public
else
  web_health=${PLATFORM_WEB_HEALTH_URL:-http://127.0.0.1:3300/health}
  api_ready=${PLATFORM_API_READY_URL:-http://127.0.0.1:3301/health/ready}
  smoke_mode=local
fi
if ! wait_url "$web_health" 60 3 || ! wait_url "$api_ready" 60 3; then
  printf 'Deploy health check FAILED on %s.\n' "$target_sha" >&2
  printf 'Image rollback: scripts/vps/rollback.sh --to-previous --acknowledge-forward-only-migrations --yes\n' >&2
  printf 'Schema recovery (destructive, last resort): scripts/vps/restore.sh %s/%s --yes-i-understand-this-replaces-data\n' "$BACKUP_DIR" "${backup_id:-<backup-id>}" >&2
  exit 1
fi
if ! SMOKE_MODE=$smoke_mode "$SCRIPT_DIR/smoke.sh"; then
  printf 'Deploy smoke FAILED on %s. Migrations already ran and are forward-only.\n' "$target_sha" >&2
  printf 'Image rollback: scripts/vps/rollback.sh --to-previous --acknowledge-forward-only-migrations --yes\n' >&2
  printf 'Schema recovery (destructive, last resort): scripts/vps/restore.sh %s/%s --yes-i-understand-this-replaces-data\n' "$BACKUP_DIR" "${backup_id:-<backup-id>}" >&2
  exit 1
fi

printf 'deployed_at=%s\n' "$(utc_now)" >>"$OPS_STATE_DIR/deploy-state.env"
log "Deploy completed: $current_sha -> $target_sha (tag $target_tag, backup ${backup_id:-unknown})"
log "Next: watch alerts/logs per docs/RELEASE_CHECKLIST.md; record the outcome."
