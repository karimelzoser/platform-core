#!/usr/bin/env sh
# Unit-style tests for apply-migrations.sh without a database.
#
# A stub `psql` simulates platform.schema_migrations and the baseline
# probes from state files, so the runner's decisions (fresh apply, legacy
# baseline, re-run no-op, checksum abort, inconsistent-schema abort,
# operator override) are exercised exactly as the real psql markers and
# variables drive them. It does not prove the probe SQL against a live
# PostgreSQL; that still needs a disposable-database run in CI.
#
# Run: sh scripts/vps/apply-migrations.test.sh
set -eu

repo_root=$(cd "$(dirname "$0")/../.." && pwd)
runner="$repo_root/scripts/vps/apply-migrations.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM
failures=0
checks=0

check() {
  # $1 = label, $2 = expected, $3 = actual
  checks=$((checks + 1))
  if [ "$2" = "$3" ]; then
    echo "ok - $1"
  else
    echo "FAIL - $1: expected [$2], got [$3]" >&2
    failures=$((failures + 1))
  fi
}

check_contains() {
  # $1 = label, $2 = haystack, $3 = needle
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

# --- stub psql -------------------------------------------------------------
mkdir -p "$work/bin"
cat >"$work/bin/psql" <<'STUB'
#!/usr/bin/env sh
# State in $STUB_STATE: ledger ("version checksum" lines), probe_through
# (highest version with schema evidence, 0 = fresh), probe_set (optional
# explicit space-separated versions with evidence), applied_bodies (stdin
# of every migration the runner actually applied).
set -eu
state=${STUB_STATE:?}
touch "$state/ledger" "$state/applied_bodies"
version=""
checksum=""
query=""
while [ $# -gt 0 ]; do
  case "$1" in
    -v)
      case "$2" in
        migration_version=*) version=${2#migration_version=} ;;
        migration_checksum=*) checksum=${2#migration_checksum=} ;;
      esac
      shift 2
      ;;
    -c)
      query=$2
      shift 2
      ;;
    *) shift ;;
  esac
done

num() { printf '%s' "$1" | sed 's/^0*//'; }

if [ -n "$query" ]; then
  case "$query" in
    *platform-migration-ledger-count*)
      grep -c . "$state/ledger" || true
      ;;
    *platform-migration-ledger-versions*)
      cut -d' ' -f1 "$state/ledger"
      ;;
    *platform-migration-permissions-tables*)
      # Permission tables exist once 0002 evidence exists.
      through=$(cat "$state/probe_through" 2>/dev/null || echo 0)
      if [ "$(num "$through")" -ge 2 ] 2>/dev/null; then echo t; else echo f; fi
      ;;
    *platform-migration-probe*)
      probe_version=$(printf '%s' "$query" | sed -n 's/.*version=\([0-9]*\).*/\1/p')
      if [ -f "$state/probe_set" ]; then
        case " $(cat "$state/probe_set") " in
          *" $probe_version "*) echo t ;;
          *) echo f ;;
        esac
      else
        through=$(cat "$state/probe_through" 2>/dev/null || echo 0)
        if [ "$(num "$probe_version")" -le "$(num "$through")" ]; then echo t; else echo f; fi
      fi
      ;;
    *)
      echo "stub psql: unexpected query: $query" >&2
      exit 1
      ;;
  esac
  exit 0
fi

input=$(cat)
case "$input" in
  *platform-migration-ledger-bootstrap*)
    exit 0
    ;;
  *platform-migration-baseline*)
    # Simulate INSERT ... WHERE NOT EXISTS (ledger empty).
    if [ -s "$state/ledger" ]; then
      exit 0
    fi
    printf '%s\n' "$input" | sed -n "s/^  ('\([0-9]*\)', '\([0-9a-f]*\)',.*/\1 \2/p" >>"$state/ledger"
    exit 0
    ;;
  *platform-migration-apply*)
    existing=$(awk -v v="$version" '$1 == v {print $2}' "$state/ledger")
    if [ -n "$existing" ]; then
      if [ "$existing" = "$checksum" ]; then
        echo "SKIP $version"
        exit 0
      fi
      echo "Applied migration checksum changed, refusing to continue: $version" >&2
      exit 3
    fi
    printf '%s %s\n' "$version" "$checksum" >>"$state/ledger"
    printf '%s\n' "$input" >>"$state/applied_bodies"
    echo "APPLIED $version"
    exit 0
    ;;
  *)
    echo "stub psql: unexpected stdin" >&2
    exit 1
    ;;
esac
STUB
chmod +x "$work/bin/psql"

# --- fixtures --------------------------------------------------------------
make_fixture() {
  # $1 = dir, remaining args = versions. Each migration body carries a
  # unique sentinel so tests can prove which bodies were (not) sent.
  dir=$1
  shift
  mkdir -p "$dir"
  : >"$dir/SHA256SUMS"
  for v in "$@"; do
    cat >"$dir/${v}_fixture.sql" <<EOF
-- fixture migration $v
BEGIN;
CREATE TABLE fixture_${v} (id int);
COMMIT;
EOF
  done
}

new_state() {
  # $1 = name, $2 = probe_through
  mkdir -p "$work/$1"
  : >"$work/$1/ledger"
  : >"$work/$1/applied_bodies"
  echo "$2" >"$work/$1/probe_through"
}

run_runner() {
  # $1 = state name, $2 = migrations dir; extra env via environment.
  # Echoes combined output; returns the runner exit code via $run_status.
  set +e
  output=$(STUB_STATE="$work/$1" PATH="$work/bin:$PATH" \
    DATABASE_URL="postgres://stub.invalid/platform" \
    PLATFORM_MIGRATIONS_DIR="$2" \
    sh "$runner" 2>&1)
  run_status=$?
  set -e
}

ledger_versions() {
  cut -d' ' -f1 "$work/$1/ledger" | tr '\n' ' ' | sed 's/ $//'
}

# --- 1. dry-run against the real migrations --------------------------------
set +e
dry_output=$(PLATFORM_MIGRATIONS_DRY_RUN=1 PLATFORM_MIGRATIONS_DIR="$repo_root/migrations" sh "$runner" 2>&1)
dry_status=$?
set -e
check "dry-run exits 0 without a database" 0 "$dry_status"
# 0053 is the one documented exception: it creates no table and replaces a
# function that already exists, so no probe can prove it monotonically (see
# baseline_probe). Every other real migration must have a probe.
no_probe_versions=$(printf '%s\n' "$dry_output" | grep 'NO-PROBE' | cut -d' ' -f1 | tr '\n' ' ' | sed 's/ $//')
check "only 0053 lacks a baseline probe (by design)" "0053" "$no_probe_versions"
real_count=$(ls "$repo_root"/migrations/[0-9][0-9][0-9][0-9]_*.sql | wc -l | tr -d ' ')
dry_count=$(printf '%s\n' "$dry_output" | grep -c 'probe=')
check "dry-run lists every migration file" "$real_count" "$dry_count"

# --- 2. fresh database: apply all, re-run is a no-op -----------------------
make_fixture "$work/fresh-migrations" 0001 0002 0003 0004
new_state fresh 0
run_runner fresh "$work/fresh-migrations"
check "fresh run succeeds" 0 "$run_status"
check "fresh run applies every migration" "0001 0002 0003 0004" "$(ledger_versions fresh)"
check_contains "fresh run sends migration bodies" "$(cat "$work/fresh/applied_bodies")" "fixture_0004"
run_runner fresh "$work/fresh-migrations"
check "re-run succeeds" 0 "$run_status"
check_contains "re-run skips applied migrations" "$output" "SKIP 0004"
check_not_contains "re-run applies nothing" "$output" "APPLIED"
check "re-run leaves ledger unchanged" "0001 0002 0003 0004" "$(ledger_versions fresh)"

# --- 3. legacy database: baseline prefix, apply only the rest --------------
new_state legacy 0003
run_runner legacy "$work/fresh-migrations"
check "legacy run succeeds" 0 "$run_status"
check_contains "legacy run baselines the applied prefix" "$output" "BASELINE 0003_fixture.sql"
check_not_contains "legacy run does not baseline pending migrations" "$output" "BASELINE 0004"
check "legacy ledger covers baseline plus applied" "0001 0002 0003 0004" "$(ledger_versions legacy)"
check_not_contains "baselined bodies are never re-sent" "$(cat "$work/legacy/applied_bodies")" "fixture_0003"
check_contains "pending migration body is sent" "$(cat "$work/legacy/applied_bodies")" "fixture_0004"
run_runner legacy "$work/fresh-migrations"
check "legacy re-run is a no-op" 0 "$run_status"
check_not_contains "legacy re-run applies nothing" "$output" "APPLIED"
check_not_contains "legacy re-run does not baseline again" "$output" "BASELINE"

# --- 4. legacy database already at head: baseline all, apply none ----------
new_state legacy-head 0004
run_runner legacy-head "$work/fresh-migrations"
check "legacy-at-head run succeeds" 0 "$run_status"
check_not_contains "legacy-at-head applies nothing" "$output" "APPLIED"
check "legacy-at-head ledger is complete" "0001 0002 0003 0004" "$(ledger_versions legacy-head)"

# --- 5. inconsistent schema evidence aborts without changes ----------------
new_state inconsistent 0
echo "0001 0003" >"$work/inconsistent/probe_set"
run_runner inconsistent "$work/fresh-migrations"
check "inconsistent evidence aborts" 1 "$run_status"
check_contains "inconsistent abort explains itself" "$output" "inconsistent"
check "inconsistent abort records nothing" "" "$(ledger_versions inconsistent)"

# --- 6. checksum mismatch on an applied migration aborts -------------------
new_state mismatch 0
echo "0001 0000000000000000000000000000000000000000000000000000000000000000" >"$work/mismatch/ledger"
run_runner mismatch "$work/fresh-migrations"
check "checksum mismatch aborts" 3 "$run_status"
check "checksum mismatch applies nothing further" "0001" "$(ledger_versions mismatch)"

# --- 7. ledger newer than the image aborts ---------------------------------
new_state newer 0
echo "9999 abc" >"$work/newer/ledger"
run_runner newer "$work/fresh-migrations"
check "unknown ledger version aborts" 1 "$run_status"
check_contains "unknown-version abort explains itself" "$output" "newer than this migrator image"

# --- 8. operator baseline override ------------------------------------------
new_state override 0002
PLATFORM_MIGRATIONS_BASELINE_THROUGH=0003 run_runner override "$work/fresh-migrations"
check "operator override succeeds" 0 "$run_status"
check_contains "operator override warns past probed evidence" "$output" "WARNING: operator baseline"
check "operator override ledger is complete" "0001 0002 0003 0004" "$(ledger_versions override)"
check_not_contains "operator-baselined body is not sent" "$(cat "$work/override/applied_bodies")" "fixture_0003"

new_state override-fresh 0
PLATFORM_MIGRATIONS_BASELINE_THROUGH=0003 run_runner override-fresh "$work/fresh-migrations"
check "override on a fresh-looking database aborts" 1 "$run_status"
check "override on fresh records nothing" "" "$(ledger_versions override-fresh)"

PLATFORM_MIGRATIONS_BASELINE_THROUGH=0003 run_runner override "$work/fresh-migrations"
check "stale override with a tracked ledger aborts" 1 "$run_status"

new_state override-low 0003
PLATFORM_MIGRATIONS_BASELINE_THROUGH=0002 run_runner override-low "$work/fresh-migrations"
check "override below probed evidence aborts" 1 "$run_status"

# --- 9. permission/template probes (0007-0010) ------------------------------
make_fixture "$work/permission-migrations" 0007 0008 0009 0010
new_state permissions 0008
run_runner permissions "$work/permission-migrations"
check "permission-probe legacy run succeeds" 0 "$run_status"
check "permission-probe ledger is complete" "0007 0008 0009 0010" "$(ledger_versions permissions)"
check_not_contains "permission-baselined bodies are not sent" "$(cat "$work/permissions/applied_bodies")" "fixture_0008"

# --- 10. duplicate versions and missing SHA256SUMS fail closed -------------
make_fixture "$work/duplicate-migrations" 0001
cp "$work/duplicate-migrations/0001_fixture.sql" "$work/duplicate-migrations/0001_other.sql"
new_state duplicate 0
run_runner duplicate "$work/duplicate-migrations"
check "duplicate migration version aborts" 1 "$run_status"

make_fixture "$work/no-sums-migrations" 0001
rm "$work/no-sums-migrations/SHA256SUMS"
new_state no-sums 0
run_runner no-sums "$work/no-sums-migrations"
check "missing SHA256SUMS aborts" 1 "$run_status"

echo
if [ "$failures" -gt 0 ]; then
  echo "$failures of $checks checks FAILED" >&2
  exit 1
fi
echo "All $checks checks passed."
