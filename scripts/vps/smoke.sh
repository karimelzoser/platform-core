#!/usr/bin/env sh
# Non-destructive post-deploy smoke checks (queue item 22).
#
# SMOKE_MODE=local  (production default while DNS is pending): loopback
#   web/API health + readiness, private infrastructure health, protected
#   metrics + backup-marker series when METRICS_TOKEN is configured.
# SMOKE_MODE=public: the same through the public HTTPS hostnames, plus
#   Keycloak OIDC discovery. Use after DNS/Traefik (or Caddy) is live.
#
# Smoke never mutates customer data. Exit non-zero on the first failure.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=ops-lib.sh
. "$SCRIPT_DIR/ops-lib.sh"

load_env_file
resolve_ops_paths
require_command "$DOCKER_BIN"
require_command curl

mode=${SMOKE_MODE:-local}
log "Smoke checks (mode: $mode)"
compose ps

if [ "$mode" = "public" ]; then
  wait_url "https://${PLATFORM_DOMAIN}/health" 60 3
  wait_url "https://${API_DOMAIN}/health/live" 60 3
  wait_url "https://${API_DOMAIN}/health/ready" 60 3
  wait_url "https://${AUTH_DOMAIN}/realms/platform/.well-known/openid-configuration" 60 3
  api_base="https://${API_DOMAIN}"
else
  web_base=${PLATFORM_WEB_BASE_URL:-http://127.0.0.1:3300}
  api_base=${PLATFORM_API_BASE_URL:-http://127.0.0.1:3301}
  wait_url "$web_base/health" 60 3
  wait_url "$api_base/health/live" 60 3
  wait_url "$api_base/health/ready" 60 3
fi

compose exec -T postgres pg_isready -U platform_admin -d platform >/dev/null
log "ok       postgres ready"
compose exec -T nats wget --spider -q http://127.0.0.1:8222/healthz
log "ok       nats healthy"
compose exec -T temporal temporal operator cluster health --address 127.0.0.1:7233 | grep -q SERVING
log "ok       temporal SERVING"

# Protected metrics: token travels in a header from the environment and is
# never printed. The backup series proves the marker wiring end to end.
if [ -n "${METRICS_TOKEN:-}" ]; then
  metrics=$("$CURL_BIN" --fail --silent --show-error --max-time 10 \
    -H "Authorization: Bearer $METRICS_TOKEN" "$api_base/metrics") \
    || die "GET /metrics with METRICS_TOKEN failed"
  printf '%s' "$metrics" | grep -q '^platform_http_requests_total' \
    || die "/metrics answered but platform series are missing"
  log "ok       /metrics protected scrape"
  if printf '%s' "$metrics" | grep -q '^platform_backup_marker_present 1'; then
    log "ok       backup marker present in metrics"
  else
    warn "backup marker series missing or 0: no verified backup yet, or BACKUP_MARKER_FILE wiring is broken. PlatformBackupStale will fire."
  fi
else
  warn "METRICS_TOKEN unset: metrics smoke skipped (preflight treats this as a hard failure in production)."
fi

api_health=$("$CURL_BIN" --fail --silent --show-error --max-time 10 "$api_base/health")
printf 'API health: %s\n' "$api_health"
log "Smoke checks passed."
