#!/usr/bin/env sh
# Back-compat wrapper: upgrades are deploys. The canonical procedure is
# scripts/vps/deploy.sh (preflight, verified backup, exact ref, tracked
# migrator, platform-only recreate, health/smoke, rollback state).
set -eu
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
if [ $# -eq 0 ]; then
  exec "$SCRIPT_DIR/deploy.sh" main
fi
exec "$SCRIPT_DIR/deploy.sh" "$@"
