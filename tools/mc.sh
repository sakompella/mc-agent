#!/usr/bin/env bash
# Persistent Minecraft stack of a set: tools/src/mc.ts. Settings and host roles are in RUNBOOK.md; with no arguments it prints its usage.
# Usage: tools/mc.sh [--set NAME] up | reset | down | status | start-client | stop-client | restart-client | sync-server [DIR] | logs [-f] [server|client|guard]
#        tools/mc.sh [--set NAME] run-server | wait-server | run-replay | tunnel      what the boot units run (RUNBOOK.md, "Boot units")
#        tools/mc.sh install-units                              install and enable the boot units
#        tools/mc.sh [--set NAME] wake | idle-stop              start a stack the idle check stopped; one idle check (RUNBOOK.md, "Idle stop")
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
# A Bun on PATH, else the checkout's own bin/bun (a Mac reached over ssh has no PATH entry for it), else the Bun server/run.sh pins.
BUN=$(type -P bun || { [[ -x $ROOT/bin/bun ]] && echo "$ROOT/bin/bun"; } || SERVER_DIR=$ROOT/server "$ROOT/server/run.sh" bun-path)
exec "$BUN" "$ROOT/tools/src/mc.ts" "$@"
