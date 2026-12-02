#!/usr/bin/env bash
# Many clients on one server: tools/src/clients.ts (RUNBOOK.md, "Many clients"); with no arguments it prints its usage.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
# A Bun on PATH, else the checkout's own bin/bun, else the Bun server/run.sh pins.
BUN=$(type -P bun || { [[ -x $ROOT/bin/bun ]] && echo "$ROOT/bin/bun"; } || SERVER_DIR=$ROOT/server "$ROOT/server/run.sh" bun-path)
exec "$BUN" "$ROOT/tools/src/clients.ts" "$@"
