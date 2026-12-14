#!/usr/bin/env sh
# Image rollback (queue item 22): pin the platform services back to a
# previous image tag and verify health. This deliberately does NOT check
# out old code and does NOT touch the database.
#
# Forward-only honesty: migrations are never reversed by this script. A
# rollback is safe only when the schema the new release applied is
# backward-compatible with the old code (expand/migrate/contract). If it
# is not, the honest paths are a forward-fix release or restoring the
# verified pre-deploy backup with scripts/vps/restore.sh (destructive).
# The --acknowledge-forward-only-migrations flag exists so that decision
# is explicit, never assumed.
#
# Usage:
#   scripts/vps/rollback.sh <image-tag> --acknowledge-forward-only-migrations --yes
#   scripts/vps/rollback.sh --to-previous --acknowledge-forward-only-migrations --yes
#   scripts/vps/rollback.sh --to-previous --dry-run
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=ops-lib.sh
. "$SCRIPT_DIR/ops-lib.sh"

target_tag=""
to_previous=0
acknowledged=0
confirmed=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --to-previous) to_previous=1 ;;
    --acknowledge-forward-only-migrations) acknowledged=1 ;;
    --yes) confirmed=1 ;;
    -h | --help)
      log "Usage: $0 (<image-tag>|--to-previous) --acknowledge-forward-only-migrations --yes [--dry-run]"
      exit 0
      ;;
    -*) die "Unknown argument: $arg" ;;
    *)
      [ -z "$target_tag" ] || die "Exactly one image tag expected."
      target_tag=$arg
      ;;
  esac
done
export DRY_RUN

load_env_file
resolve_ops_paths
guard_hostname
guard_production_db

if [ "$to_previous" = "1" ]; then
  state_file="$OPS_STATE_DIR/deploy-state.env"
  [ -f "$state_file" ] || die "No deploy state at $state_file; pass an explicit image tag."
  target_tag=$(sed -n 's/^previous_tag=//p' "$state_file" | head -n 1)
  [ -n "$target_tag" ] && [ "$target_tag" != "unknown" ] ||
    die "Deploy state has no usable previous_tag; pass an explicit image tag."
fi
[ -n "$target_tag" ] || die "Usage: $0 (<image-tag>|--to-previous) --acknowledge-forward-only-migrations --yes"
case "$target_tag" in
  *[!A-Za-z0-9._-]*)
    die "Refusing rollback: image tag '$target_tag' contains unexpected characters."
    ;;
esac

current_tag=${PLATFORM_IMAGE_TAG:-unknown}
log "Current image tag: $current_tag"
log "Rollback target:   $target_tag"
warn "Migrations are forward-only and will NOT be reversed. Rollback is safe only if the applied schema is backward-compatible with the old code; otherwise forward-fix or restore the pre-deploy backup."

if [ "$target_tag" = "$current_tag" ]; then
  die "Rollback target equals the current tag ($current_tag); nothing to roll back."
fi

if [ "$DRY_RUN" = "1" ]; then
  log "Dry run plan:"
  log "+ verify local images preneura/{api,worker,web,ai-gateway}:$target_tag exist"
  log "+ set PLATFORM_IMAGE_TAG=$target_tag in env file"
  log "+ compose up -d api worker ai-gateway web (database untouched)"
  log "+ wait health/readiness, then smoke.sh"
  exit 0
fi

[ "$acknowledged" = "1" ] ||
  die "Refusing rollback without --acknowledge-forward-only-migrations (see warning above)."
[ "$confirmed" = "1" ] || die "Refusing rollback without --yes."

require_command "$DOCKER_BIN"
for service in api worker web ai-gateway; do
  if ! "$DOCKER_BIN" image inspect "preneura/${service}:${target_tag}" >/dev/null 2>&1; then
    die "Image preneura/${service}:${target_tag} not present locally. Rollback needs the previous images on this host (or a registry pull, once CI publishing exists); refusing to guess."
  fi
  log "ok       preneura/${service}:${target_tag} present"
done

replace_env_value PLATFORM_IMAGE_TAG "$target_tag"
compose config --quiet
if [ "$DEPLOY_EDGE" = "caddy" ]; then
  compose up -d api worker ai-gateway web caddy
else
  compose up -d api worker ai-gateway web
fi

if [ "$DEPLOY_EDGE" = "caddy" ]; then
  web_health="https://${PLATFORM_DOMAIN}/health"
  api_ready="https://${API_DOMAIN}/health/ready"
  smoke_mode=public
else
  web_health=${PLATFORM_WEB_HEALTH_URL:-http://127.0.0.1:3300/health}
  api_ready=${PLATFORM_API_READY_URL:-http://127.0.0.1:3301/health/ready}
  smoke_mode=local
fi
wait_url "$web_health" 60 3
wait_url "$api_ready" 60 3
SMOKE_MODE=$smoke_mode "$SCRIPT_DIR/smoke.sh"

mkdir -p "$OPS_STATE_DIR"
printf 'rolled_back_at=%s\nrolled_back_from_tag=%s\nrolled_back_to_tag=%s\n' \
  "$(utc_now)" "$current_tag" "$target_tag" >>"$OPS_STATE_DIR/deploy-state.env"
log "Rollback completed: $current_tag -> $target_tag (database untouched; migrations remain applied)."
