#!/usr/bin/env sh
# Shared helpers for the production deploy / backup / restore-drill scripts
# (queue item 22). POSIX sh, no bashisms, so every script that sources this
# file passes `sh -n` and runs on a stock Ubuntu host.
#
# Rules enforced here:
#   * The env file is parsed, never sourced/evaluated. Values are never
#     printed by any helper; checks report variable names only.
#   * Secrets are passed to containers by environment pass-through
#     (`compose exec -e PGPASSWORD`), never as argv values.
#   * Every mutating command goes through run_cmd(), which honours
#     DRY_RUN=1 by printing the plan instead of executing it.
#   * Host/database guards refuse to run against the wrong target.
#
# Test hooks (used by ops.test.sh with stub binaries, harmless in prod):
#   PLATFORM_REPO_ROOT, PLATFORM_ENV_FILE, PLATFORM_DOCKER_BIN,
#   PLATFORM_GIT_BIN, PLATFORM_CURL_BIN, PLATFORM_HOSTNAME_OVERRIDE.

ops_script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=${PLATFORM_REPO_ROOT:-$(CDPATH='' cd -- "$ops_script_dir/../.." && pwd)}
VPS_DIR="$REPO_ROOT/docker/vps"
ENV_FILE=${PLATFORM_ENV_FILE:-"$VPS_DIR/.env"}
COMPOSE_FILE="$VPS_DIR/compose.yml"
LOOPBACK_OVERRIDE="$REPO_ROOT/ops/compose.loopback.yml"
DOCKER_BIN=${PLATFORM_DOCKER_BIN:-docker}
GIT_BIN=${PLATFORM_GIT_BIN:-git}
CURL_BIN=${PLATFORM_CURL_BIN:-curl}
DRY_RUN=${DRY_RUN:-0}

log() { printf '%s\n' "$*"; }
warn() { printf 'WARN: %s\n' "$*" >&2; }
die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

# Print a command (dry-run) or execute it. Callers must never pass secret
# values as arguments; secrets travel via the environment only.
run_cmd() {
  if [ "$DRY_RUN" = "1" ]; then
    printf '+ %s\n' "$*"
  else
    "$@"
  fi
}

# Parse KEY=VALUE lines from the env file and export them. No evaluation:
# a value containing $(...) or backticks stays a literal string.
load_env_file() {
  [ -f "$ENV_FILE" ] || die "Missing env file: $ENV_FILE (copy docker/vps/.env.example and fill it in; see docs/DEPLOYMENT_AND_DR.md)"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      '' | '#'*) continue ;;
      *=*) ;;
      *) continue ;;
    esac
    key=${line%%=*}
    value=${line#*=}
    case "$key" in
      *[!A-Z0-9_]* | [0-9]*) continue ;;
    esac
    # Strip one layer of matching quotes and a trailing CR.
    value=$(printf '%s' "$value" | tr -d '\r')
    case "$value" in
      \"*\") value=${value#\"}; value=${value%\"} ;;
      \'*\') value=${value#\'}; value=${value%\'} ;;
    esac
    export "$key=$value"
  done <"$ENV_FILE"
}

# Derived paths, resolved after load_env_file so env overrides apply.
resolve_ops_paths() {
  BACKUP_DIR=${BACKUP_DIR:-"$VPS_DIR/backups"}
  case "$BACKUP_DIR" in
    /*) ;;
    *) BACKUP_DIR="$VPS_DIR/${BACKUP_DIR#./}" ;;
  esac
  OPS_STATE_DIR=${OPS_STATE_DIR:-"$VPS_DIR/ops-state"}
  case "$OPS_STATE_DIR" in
    /*) ;;
    *) OPS_STATE_DIR="$VPS_DIR/${OPS_STATE_DIR#./}" ;;
  esac
  BACKUP_MARKER_FILE_HOST=${BACKUP_MARKER_FILE_HOST:-"$OPS_STATE_DIR/backup-marker"}
  DEPLOY_EDGE=${DEPLOY_EDGE:-external}
  PLATFORM_DB_NAME=${PLATFORM_DB_NAME:-platform}
  export BACKUP_DIR OPS_STATE_DIR BACKUP_MARKER_FILE_HOST DEPLOY_EDGE PLATFORM_DB_NAME
}

# docker compose for the VPS project. With DEPLOY_EDGE=external|none the
# loopback override publishes web/api on 127.0.0.1:3300/3301 only, because
# the existing Traefik owns 80/443 on the production host and the platform
# must never fight it (or n8n) for those ports.
compose() {
  if [ "${DEPLOY_EDGE:-external}" = "caddy" ]; then
    "$DOCKER_BIN" compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
  else
    "$DOCKER_BIN" compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" -f "$LOOPBACK_OVERRIDE" "$@"
  fi
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "Required command not found: $1"
}

is_placeholder() {
  case "$1" in
    '' | CHANGE_ME | change_me | changeme | TODO | *example.com*) return 0 ;;
    *) return 1 ;;
  esac
}

# env_value NAME -> value or empty. Indirect expansion without eval of the
# value itself (printenv reads the exported variable).
env_value() {
  printenv "$1" 2>/dev/null || true
}

# check_required NAME: records failure in OPS_CHECK_FAILURES, prints name only.
OPS_CHECK_FAILURES=0
check_required() {
  value=$(env_value "$1")
  if is_placeholder "$value"; then
    printf 'MISSING  %s (unset or placeholder)\n' "$1" >&2
    OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
  else
    printf 'ok       %s\n' "$1"
  fi
}

# check_secret NAME MIN_LENGTH: presence + minimum length, never the value.
check_secret() {
  value=$(env_value "$1")
  if is_placeholder "$value"; then
    printf 'MISSING  %s (unset or placeholder)\n' "$1" >&2
    OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
  elif [ "${#value}" -lt "$2" ]; then
    printf 'SHORT    %s (shorter than %s characters; rotate to a generated secret)\n' "$1" "$2" >&2
    OPS_CHECK_FAILURES=$((OPS_CHECK_FAILURES + 1))
  else
    printf 'ok       %s\n' "$1"
  fi
}

# Refuse to run on the wrong host when the operator pinned one.
guard_hostname() {
  if [ -n "${PLATFORM_EXPECTED_HOSTNAME:-}" ]; then
    actual=${PLATFORM_HOSTNAME_OVERRIDE:-$(hostname)}
    if [ "$actual" != "$PLATFORM_EXPECTED_HOSTNAME" ]; then
      die "Refusing to run: hostname '$actual' != PLATFORM_EXPECTED_HOSTNAME '$PLATFORM_EXPECTED_HOSTNAME'. Wrong host?"
    fi
    log "ok       hostname guard ($actual)"
  fi
}

# Refuse to run against a database that is not the expected production DB.
guard_production_db() {
  expected=${PLATFORM_EXPECTED_DB_NAME:-platform}
  case "$PLATFORM_DB_NAME" in
    *[!a-z0-9_]* | [0-9]* | '')
      die "Refusing to run: PLATFORM_DB_NAME '$PLATFORM_DB_NAME' is not a plain database name."
      ;;
  esac
  if [ "$PLATFORM_DB_NAME" != "$expected" ]; then
    die "Refusing to run: PLATFORM_DB_NAME '$PLATFORM_DB_NAME' != expected production database '$expected'. Wrong target?"
  fi
  log "ok       database guard ($PLATFORM_DB_NAME)"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# replace_env_value KEY VALUE: update the env file in place, mode 0600.
# The value is written to the file only; it is never printed.
replace_env_value() {
  tmp=$(mktemp)
  awk -v key="$1" -v value="$2" '
    BEGIN { found = 0 }
    $0 ~ "^" key "=" { print key "=" value; found = 1; next }
    { print }
    END { if (!found) print key "=" value }
  ' "$ENV_FILE" >"$tmp"
  mv "$tmp" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  export "$1=$2"
}

wait_url() {
  url=$1
  attempts=${2:-60}
  delay=${3:-3}
  i=1
  while [ "$i" -le "$attempts" ]; do
    if "$CURL_BIN" --fail --silent --show-error --max-time 5 "$url" >/dev/null 2>&1; then
      log "ok       $url"
      return 0
    fi
    i=$((i + 1))
    sleep "$delay"
  done
  printf 'Timed out waiting for %s\n' "$url" >&2
  return 1
}

# psql against a database in the compose postgres service. PGPASSWORD is
# passed through the environment, never as an argument.
pg_psql() {
  db=$1
  shift
  PGPASSWORD=${POSTGRES_ADMIN_PASSWORD:-} compose exec -T -e PGPASSWORD postgres \
    psql -U platform_admin -d "$db" -v ON_ERROR_STOP=1 "$@"
}

utc_stamp() { date -u +%Y%m%dT%H%M%SZ; }
utc_now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
epoch_now() { date -u +%s; }
