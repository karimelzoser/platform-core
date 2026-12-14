#!/usr/bin/env sh
# Unit-style tests for the deploy/backup/DR scripts (queue item 22) with
# stub docker/git/curl/age/rclone binaries. No database, no network, no
# production host. Proves guard rails (wrong host/db, placeholder/short
# secrets, dirty tree, production scratch names), dry-run plans, backup
# verification/marker/retention/encryption/offsite behaviour, deploy and
# rollback flows, and compose wiring structure.
#
# Run: sh scripts/vps/ops.test.sh
set -u

repo_root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM
failures=0
checks=0

check() {
  checks=$((checks + 1))
  if [ "$2" = "$3" ]; then
    echo "ok - $1"
  else
    echo "FAIL - $1: expected [$2], got [$3]" >&2
    failures=$((failures + 1))
  fi
}
check_contains() {
  checks=$((checks + 1))
  case "$2" in
    *"$3"*) echo "ok - $1" ;;
    *)
      echo "FAIL - $1: missing [$3]" >&2
      failures=$((failures + 1))
      ;;
  esac
}
check_not_contains() {
  checks=$((checks + 1))
  case "$2" in
    *"$3"*)
      echo "FAIL - $1: unexpectedly contains [$3]" >&2
      failures=$((failures + 1))
      ;;
    *) echo "ok - $1" ;;
  esac
}
check_file() {
  checks=$((checks + 1))
  if [ -e "$2" ]; then echo "ok - $1"; else
    echo "FAIL - $1: missing file $2" >&2
    failures=$((failures + 1))
  fi
}

# --- stubs -----------------------------------------------------------------
mkdir -p "$work/bin"
cat >"$work/bin/docker" <<'STUB'
#!/usr/bin/env sh
echo "docker $*" >>"$STUB_LOG"
case "$1" in
  volume) [ "${STUB_MEDIA:-0}" = "1" ] && exit 0 || exit 1 ;;
  image) [ "${STUB_IMAGE_MISSING:-0}" = "1" ] && exit 1 || exit 0 ;;
  run)
    # media tar: find the :/backup mount and create the archive there
    for a in "$@"; do
      case "$a" in
        *:/backup) touch "${a%:/backup}/platform-media.tar.gz" ;;
      esac
    done
    exit 0
    ;;
  compose) shift ;;
  *) exit 0 ;;
esac
# strip compose global options
while [ $# -gt 0 ]; do
  case "$1" in
    --env-file | -f) shift 2 ;;
    *) break ;;
  esac
done
sub=${1:-}
[ $# -gt 0 ] && shift
case "$sub" in
  version) echo "Docker Compose version v2.stub" ;;
  config | ps | build | up | stop) exit 0 ;;
  run) exit 0 ;;
  exec)
    # exec -T [-e VAR] <service> <cmd...>
    while [ $# -gt 0 ]; do
      case "$1" in
        -T) shift ;;
        -e) shift 2 ;;
        *) break ;;
      esac
    done
    service=$1; shift
    cmd=$1; shift
    case "$cmd" in
      pg_dump)
        db=""
        while [ $# -gt 0 ]; do
          [ "$1" = "-d" ] && db=$2
          shift
        done
        echo "FAKE-DUMP-$db"
        ;;
      pg_dumpall) echo "-- fake globals" ;;
      pg_restore)
        input=$(cat)
        case "$input" in
          *CORRUPT*) exit 1 ;;
          *) exit 0 ;;
        esac
        ;;
      psql)
        query=""
        while [ $# -gt 0 ]; do
          case "$1" in
            -tAc | -c) query=$2; shift 2 ;;
            *) shift ;;
          esac
        done
        case "$query" in
          *"count(*) ||"*) echo "${STUB_LEDGER_COUNT:-63} 0063" ;;
          *"count(*) FROM platform.schema_migrations"*) echo "${STUB_LEDGER_COUNT:-63}" ;;
          *"max(version)"*) echo "0063" ;;
          *"count(*) FROM"*) echo "7" ;;
          *) : ;;
        esac
        ;;
      pg_isready) exit 0 ;;
      wget) exit 0 ;;
      temporal) echo "SERVING" ;;
      *) exit 0 ;;
    esac
    ;;
  *) exit 0 ;;
esac
STUB
cat >"$work/bin/git" <<'STUB'
#!/usr/bin/env sh
echo "git $*" >>"$STUB_LOG"
# skip -C <dir>
[ "$1" = "-C" ] && shift 2
case "$1" in
  rev-parse) echo "0123456789abcdef0123456789abcdef01234567" ;;
  status) [ -n "${STUB_GIT_DIRTY:-}" ] && echo " M dirty-file" ;;
  *) exit 0 ;;
esac
STUB
cat >"$work/bin/curl" <<'STUB'
#!/usr/bin/env sh
echo "curl $*" >>"$STUB_LOG"
for a in "$@"; do
  case "$a" in
    */metrics)
      echo "platform_http_requests_total 1"
      echo "platform_backup_marker_present 1"
      echo "platform_backup_age_seconds 60"
      exit 0
      ;;
    */health) echo '{"status":"ok"}'; exit 0 ;;
  esac
done
exit 0
STUB
cat >"$work/bin/age" <<'STUB'
#!/usr/bin/env sh
echo "age $*" >>"$STUB_LOG"
out=""; input=""
while [ $# -gt 0 ]; do
  case "$1" in
    --output) out=$2; shift 2 ;;
    --recipient | --recipients-file | --identity) shift 2 ;;
    --encrypt | --decrypt) shift ;;
    *) input=$1; shift ;;
  esac
done
cp "$input" "$out"
STUB
cat >"$work/bin/rclone" <<'STUB'
#!/usr/bin/env sh
echo "rclone $*" >>"$STUB_LOG"
[ "${STUB_RCLONE_FAIL:-0}" = "1" ] && exit 1
exit 0
STUB
chmod +x "$work/bin/"*

repo_migrations=$(ls "$repo_root"/migrations/[0-9]*.sql | wc -l | tr -d ' ')
export STUB_LOG="$work/stub.log"
export STUB_LEDGER_COUNT=$repo_migrations
export PLATFORM_REPO_ROOT=$repo_root
export PLATFORM_DOCKER_BIN="$work/bin/docker"
export PLATFORM_GIT_BIN="$work/bin/git"
export PLATFORM_CURL_BIN="$work/bin/curl"
export PATH="$work/bin:$PATH"

secret=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
make_env() {
  # $1 = env file path; extra KEY=VALUE lines on stdin
  cat >"$1" <<EOF
PLATFORM_DOMAIN=app.example.com
API_DOMAIN=api.example.com
AUTH_DOMAIN=auth.example.com
ACME_EMAIL=ops@example.com
APP_ENV=production
PLATFORM_IMAGE_TAG=currenttag01
DEPLOY_EDGE=external
POSTGRES_ADMIN_PASSWORD=$secret
PLATFORM_MIGRATOR_DB_PASSWORD=$secret
PLATFORM_APP_DB_PASSWORD=$secret
KEYCLOAK_DB_PASSWORD=$secret
TEMPORAL_DB_PASSWORD=$secret
VALKEY_PASSWORD=$secret
NATS_PASSWORD=$secret
KEYCLOAK_ADMIN_PASSWORD=$secret
AI_GATEWAY_SERVICE_TOKEN=$secret
METRICS_TOKEN=$secret
PLATFORM_SECRET_DEVELOPER_WEBHOOK_SIGNING_MASTER=$secret
LOG_LEVEL=info
PLATFORM_DB_NAME=platform
PLATFORM_EXPECTED_DB_NAME=platform
BACKUP_DIR=$work/backups
OPS_STATE_DIR=$work/ops-state
BACKUP_RETENTION_DAYS=14
BACKUP_RETENTION_MIN_KEEP=3
BACKUP_ENCRYPTION=none
PLATFORM_MIN_FREE_GB=0
EOF
  cat >>"$1"
  chmod 600 "$1"
  export PLATFORM_ENV_FILE=$1
}
run_script() {
  # echoes combined output; exit code in $?
  sh "$repo_root/scripts/vps/$1" ${2+"$@"} 2>&1
}

# --- preflight -------------------------------------------------------------
make_env "$work/env-good" </dev/null
out=$(sh "$repo_root/scripts/vps/preflight.sh" 2>&1); code=$?
check "preflight passes with complete env" 0 "$code"
check_contains "preflight warns about placeholder DNS" "$out" "public DNS/TLS is NOT ready"
check_contains "preflight warns about offsite gap" "$out" "not disaster recovery"
check_not_contains "preflight never prints secret values" "$out" "$secret"

make_env "$work/env-missing" <<EOF
METRICS_TOKEN=
EOF
# last value wins in parser? No: both lines export in order, empty last wins.
out=$(sh "$repo_root/scripts/vps/preflight.sh" --skip-docker 2>&1); code=$?
check "preflight fails when METRICS_TOKEN empty" 1 "$code"
check_contains "preflight names the missing var" "$out" "MISSING  METRICS_TOKEN"

sed "s/^METRICS_TOKEN=.*/METRICS_TOKEN=short/" "$work/env-good" >"$work/env-short"
chmod 600 "$work/env-short"; export PLATFORM_ENV_FILE="$work/env-short"
out=$(sh "$repo_root/scripts/vps/preflight.sh" --skip-docker 2>&1); code=$?
check "preflight fails on short METRICS_TOKEN" 1 "$code"
check_contains "preflight reports SHORT" "$out" "SHORT    METRICS_TOKEN"

sed "s/^PLATFORM_SECRET_DEVELOPER_WEBHOOK_SIGNING_MASTER=.*/PLATFORM_SECRET_DEVELOPER_WEBHOOK_SIGNING_MASTER=CHANGE_ME/" \
  "$work/env-good" >"$work/env-placeholder"
chmod 600 "$work/env-placeholder"; export PLATFORM_ENV_FILE="$work/env-placeholder"
out=$(sh "$repo_root/scripts/vps/preflight.sh" --skip-docker 2>&1); code=$?
check "preflight fails on placeholder webhook master" 1 "$code"

make_env "$work/env-host" <<EOF
PLATFORM_EXPECTED_HOSTNAME=some-other-host
EOF
out=$(PLATFORM_HOSTNAME_OVERRIDE=real-host sh "$repo_root/scripts/vps/preflight.sh" --skip-docker 2>&1); code=$?
check "preflight refuses wrong host" 1 "$code"
check_contains "wrong-host message" "$out" "Wrong host"

# --- backup ----------------------------------------------------------------
export PLATFORM_ENV_FILE="$work/env-good"
: >"$STUB_LOG"
out=$(sh "$repo_root/scripts/vps/backup.sh" --dry-run 2>&1); code=$?
check "backup dry-run exits 0" 0 "$code"
check_contains "backup dry-run shows plan" "$out" "Dry run: would create backup"
check "backup dry-run made no docker calls" "" "$(cat "$STUB_LOG")"

sed "s/^PLATFORM_DB_NAME=.*/PLATFORM_DB_NAME=someone_elses_db/" "$work/env-good" >"$work/env-wrongdb"
chmod 600 "$work/env-wrongdb"; export PLATFORM_ENV_FILE="$work/env-wrongdb"
out=$(sh "$repo_root/scripts/vps/backup.sh" 2>&1); code=$?
check "backup refuses wrong database name" 1 "$code"
check_contains "wrong-db message" "$out" "Wrong target"

export PLATFORM_ENV_FILE="$work/env-good"
out=$(sh "$repo_root/scripts/vps/backup.sh" 2>&1); code=$?
check "backup succeeds with stubs" 0 "$code"
backup_dir=$(ls -d "$work"/backups/20*T*Z | sort | tail -n 1)
check_file "backup manifest exists" "$backup_dir/manifest.txt"
check_file "backup checksums exist" "$backup_dir/SHA256SUMS"
check_file "backup marker touched" "$work/ops-state/backup-marker"
check_contains "manifest records ledger" "$(cat "$backup_dir/manifest.txt")" "migration_ledger_count=$repo_migrations"
check_contains "manifest honest about offsite" "$(cat "$backup_dir/manifest.txt")" "offsite=disabled"

out=$(sh "$repo_root/scripts/vps/verify-backup.sh" "$backup_dir" 2>&1); code=$?
check "verify-backup passes on fresh backup" 0 "$code"
echo tampered >>"$backup_dir/platform.dump"
out=$(sh "$repo_root/scripts/vps/verify-backup.sh" "$backup_dir" 2>&1); code=$?
check "verify-backup detects tampering" 1 "$code"
# restore pristine content for later drill tests
printf 'FAKE-DUMP-platform\n' >"$backup_dir/platform.dump"
(cd "$backup_dir" && sha256sum -- *.dump globals.sql manifest.txt >SHA256SUMS.tmp && mv SHA256SUMS.tmp SHA256SUMS)

# retention: 4 ancient backups + min_keep 3 -> prune down to 3 total
for d in 20200101T000000Z 20200102T000000Z 20200103T000000Z 20200104T000000Z; do
  mkdir -p "$work/backups/$d"
  touch -d '30 days ago' "$work/backups/$d"
done
sleep 1
out=$(sh "$repo_root/scripts/vps/backup.sh" 2>&1); code=$?
check "second backup succeeds" 0 "$code"
remaining=$(ls -d "$work"/backups/20*T*Z | wc -l | tr -d ' ')
check "retention keeps minimum, prunes ancient" 3 "$remaining"

# encryption + offsite
make_env "$work/env-enc" <<EOF
BACKUP_ENCRYPTION=age
BACKUP_AGE_RECIPIENT=age1stubrecipient
BACKUP_OFFSITE_TARGET=remote:platform-backups
EOF
# make_env wrote BACKUP_ENCRYPTION=none first; later line wins in parser.
: >"$STUB_LOG"
out=$(sh "$repo_root/scripts/vps/backup.sh" 2>&1); code=$?
check "encrypted+offsite backup succeeds" 0 "$code"
enc_dir=$(ls -d "$work"/backups/20*T*Z | sort | tail -n 1)
check_file "encrypted dump exists" "$enc_dir/platform.dump.age"
checks=$((checks + 1))
if [ -e "$enc_dir/platform.dump" ]; then
  echo "FAIL - plaintext dump removed after encryption" >&2; failures=$((failures + 1))
else
  echo "ok - plaintext dump removed after encryption"
fi
check_contains "offsite copy invoked" "$(cat "$STUB_LOG")" "rclone copy"
check_contains "manifest records encryption" "$(cat "$enc_dir/manifest.txt")" "encryption=age"
out=$(BACKUP_AGE_IDENTITY_FILE="$work/fake-identity" sh "$repo_root/scripts/vps/verify-backup.sh" "$enc_dir" 2>&1); code=$?
check "verify-backup decrypts and verifies" 0 "$code"

# offsite failure: marker must NOT move
marker_before=$(cat "$work/ops-state/backup-marker")
sleep 1
out=$(STUB_RCLONE_FAIL=1 sh "$repo_root/scripts/vps/backup.sh" 2>&1); code=$?
check "backup fails when offsite copy fails" 1 "$code"
check "marker untouched on offsite failure" "$marker_before" "$(cat "$work/ops-state/backup-marker")"

# encryption requested without recipient: fail closed
make_env "$work/env-enc-bad" <<EOF
BACKUP_ENCRYPTION=age
EOF
out=$(sh "$repo_root/scripts/vps/backup.sh" 2>&1); code=$?
check "age without recipient fails closed" 1 "$code"

# --- deploy ----------------------------------------------------------------
export PLATFORM_ENV_FILE="$work/env-good"
: >"$STUB_LOG"
out=$(sh "$repo_root/scripts/vps/deploy.sh" v1.2.3 --dry-run 2>&1); code=$?
check "deploy dry-run exits 0" 0 "$code"
check_contains "deploy dry-run shows backup step" "$out" "backup.sh (verified backup"
check_contains "deploy dry-run shows migrator" "$out" "tracked migrator"
check_not_contains "deploy dry-run builds nothing" "$(cat "$STUB_LOG")" "build"

out=$(STUB_GIT_DIRTY=1 sh "$repo_root/scripts/vps/deploy.sh" v1.2.3 2>&1); code=$?
check "deploy refuses dirty tree" 1 "$code"

sleep 1
out=$(sh "$repo_root/scripts/vps/deploy.sh" v1.2.3 2>&1); code=$?
check "deploy succeeds with stubs" 0 "$code"
check_contains "deploy records completion" "$out" "Deploy completed"
check_file "deploy state recorded" "$work/ops-state/deploy-state.env"
check_contains "deploy state has previous tag" "$(cat "$work/ops-state/deploy-state.env")" "previous_tag=currenttag01"
check_contains "image tag pinned to sha" "$(grep '^PLATFORM_IMAGE_TAG=' "$work/env-good")" "PLATFORM_IMAGE_TAG=0123456789ab"
check_contains "deploy built platform only" "$(cat "$STUB_LOG")" "build migrate api worker ai-gateway web"
check_not_contains "deploy never builds caddy on external edge" "$(cat "$STUB_LOG")" "build migrate api worker ai-gateway web caddy"

# --- rollback --------------------------------------------------------------
out=$(sh "$repo_root/scripts/vps/rollback.sh" --to-previous --dry-run 2>&1); code=$?
check "rollback dry-run exits 0" 0 "$code"
check_contains "rollback warns forward-only" "$out" "forward-only"
out=$(sh "$repo_root/scripts/vps/rollback.sh" --to-previous --yes 2>&1); code=$?
check "rollback refuses without acknowledgement" 1 "$code"
out=$(STUB_IMAGE_MISSING=1 sh "$repo_root/scripts/vps/rollback.sh" --to-previous \
  --acknowledge-forward-only-migrations --yes 2>&1); code=$?
check "rollback refuses missing previous images" 1 "$code"
out=$(sh "$repo_root/scripts/vps/rollback.sh" --to-previous \
  --acknowledge-forward-only-migrations --yes 2>&1); code=$?
check "rollback succeeds with stubs" 0 "$code"
check_contains "rollback pins previous tag" "$(grep '^PLATFORM_IMAGE_TAG=' "$work/env-good")" "PLATFORM_IMAGE_TAG=currenttag01"
out=$(sh "$repo_root/scripts/vps/rollback.sh" currenttag01 \
  --acknowledge-forward-only-migrations --yes 2>&1); code=$?
check "rollback to current tag refused" 1 "$code"

# --- restore drill ---------------------------------------------------------
export PLATFORM_ENV_FILE="$work/env-good"
for bad in platform keycloak temporal postgres production_db; do
  out=$(sh "$repo_root/scripts/vps/restore-drill.sh" "$backup_dir" --scratch-db "$bad" 2>&1); code=$?
  check "drill refuses scratch name $bad" 1 "$code"
done
out=$(sh "$repo_root/scripts/vps/restore-drill.sh" "$backup_dir" --dry-run 2>&1); code=$?
check "drill dry-run exits 0" 0 "$code"
check_contains "drill dry-run shows scratch plan" "$out" "CREATE DATABASE platform_restore_drill"

: >"$STUB_LOG"
out=$(sh "$repo_root/scripts/vps/restore-drill.sh" "$backup_dir" 2>&1); code=$?
check "restore drill passes with stubs" 0 "$code"
check_contains "drill reports RTO" "$out" "Restore drill PASSED"
report=$(ls "$work"/ops-state/restore-drills/*.md | tail -n 1)
check_contains "drill report has ledger" "$(cat "$report")" "migration ledger: $repo_migrations"
check_contains "drill dropped scratch" "$(cat "$STUB_LOG")" "DROP DATABASE IF EXISTS platform_restore_drill"

out=$(STUB_LEDGER_COUNT=1 sh "$repo_root/scripts/vps/restore-drill.sh" "$backup_dir" 2>&1); code=$?
check "drill fails on ledger mismatch" 1 "$code"

# --- restore guards --------------------------------------------------------
out=$(sh "$repo_root/scripts/vps/restore.sh" "$backup_dir" --dry-run 2>&1); code=$?
check "restore dry-run exits 0 without confirmation" 0 "$code"
out=$(sh "$repo_root/scripts/vps/restore.sh" "$backup_dir" 2>&1); code=$?
check "restore refuses without confirmation" 2 "$code"

# --- smoke -----------------------------------------------------------------
out=$(SMOKE_MODE=local sh "$repo_root/scripts/vps/smoke.sh" 2>&1); code=$?
check "local smoke passes with stubs" 0 "$code"
check_contains "smoke checks backup marker series" "$out" "backup marker present"

# --- compose structure -----------------------------------------------------
if command -v python3 >/dev/null 2>&1; then
  out=$(python3 - "$repo_root" <<'PY' 2>&1
import sys, yaml
root = sys.argv[1]
vps = yaml.safe_load(open(f"{root}/docker/vps/compose.yml"))
for name, svc in vps["services"].items():
    assert "logging" in svc, f"{name} missing log rotation"
    assert svc["logging"]["options"]["max-size"] == "10m", name
    assert "mem_limit" in svc and "cpus" in svc, f"{name} missing limits"
    assert "restart" in svc, f"{name} missing restart policy"
api, worker = vps["services"]["api"], vps["services"]["worker"]
for key in ["METRICS_TOKEN", "WORKER_HEALTH_FILE", "BACKUP_MARKER_FILE",
            "AI_GATEWAY_SERVICE_TOKEN",
            "PLATFORM_SECRET_DEVELOPER_WEBHOOK_SIGNING_MASTER"]:
    assert key in api["environment"], f"api missing {key}"
for key in ["METRICS_TOKEN", "WORKER_HEALTH_FILE", "BACKUP_MARKER_FILE",
            "PLATFORM_SECRET_DEVELOPER_WEBHOOK_SIGNING_MASTER"]:
    assert key in worker["environment"], f"worker missing {key}"
assert api["environment"]["WORKER_HEALTH_FILE"] == worker["environment"]["WORKER_HEALTH_FILE"]
assert any("ops-state" in str(v) for v in api["volumes"])
assert any("ops-state" in str(v) for v in worker["volumes"])
# Only caddy may publish public ports in the base file.
for name, svc in vps["services"].items():
    if name != "caddy":
        assert "ports" not in svc, f"{name} publishes host ports"
loop = yaml.safe_load(open(f"{root}/ops/compose.loopback.yml"))
assert loop["services"]["web"]["ports"] == ["127.0.0.1:3300:3000"]
assert loop["services"]["api"]["ports"] == ["127.0.0.1:3301:3001"]
prod = yaml.safe_load(open(f"{root}/docker/compose.production.yml"))
assert set(prod["services"]) == {"migrate", "api", "worker", "ai-gateway", "web"}
for name, svc in prod["services"].items():
    assert "logging" in svc, f"prod {name} missing log rotation"
    if name != "migrate":
        assert "healthcheck" in svc, f"prod {name} missing healthcheck"
print("compose-structure-ok")
PY
); code=$?
  check "compose structure assertions" 0 "$code"
  check_contains "compose structure ok marker" "$out" "compose-structure-ok"
else
  echo "skip - python3 unavailable for compose structure checks"
fi

echo ""
echo "ops.test.sh: $checks checks, $failures failures"
[ "$failures" -eq 0 ]
