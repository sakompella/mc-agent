#!/usr/bin/env bash
# End-to-end check: client on the M4 and server (in the VM, or on the M4) healthy, Clef on the M5 drives the player, no java on the M5.
# Usage: tools/check_live.sh [seconds]
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SECONDS_TO_RUN=${1:-60}
RCON="python3 $ROOT/bench/rcon.py"
PLAYER=$(cat "$ROOT/client/player_name.txt")
# run/site.env sets M5_SSH: a command that runs its one argument as a shell command on the Clef Mac.
[[ -f $ROOT/run/site.env ]] && source "$ROOT/run/site.env"
M5() { $M5_SSH "$1"; }
pos() { $RCON "data get entity $PLAYER Pos" | sed 's/.*: //'; }

fail=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }

status=$("$ROOT/tools/mc.sh" status)
check "client running (launchd)" '[[ $(grep -c "state = running" <<<"$status") -eq 1 ]]'
check "server running (systemd in the VM, or run.sh on this Mac)" 'grep -qE "SubState=running|^  running pid" <<<"$status"'
check "bridge healthy" 'grep -q "\"ok\":true" <<<"$status"'
check "no guard breach" '! grep -q "GUARD BREACH" <<<"$status"'

"$ROOT/tools/mc.sh" reset >/dev/null
sleep 2
before=$(pos)
loop=$(M5 "cd ~/sandbox/clef-minecraft-bench && ./run_loop.sh $SECONDS_TO_RUN 640x360 2>&1 | tail -40")
after=$(pos)
echo "position before: $before"
echo "position after:  $after"
summary=$(M5 "cat ~/sandbox/clef-minecraft-bench/results/loop_summary.json")
echo "$summary"
rate=$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d.get("decisions_per_s") or d.get("decisions_per_second") or 0)' "$summary" 2>/dev/null || echo 0)
errors=$(grep -ciE "traceback|error|exception" <<<"$loop" || true)
check "decision rate >= 0.9/s (got $rate)" 'python3 -c "import sys; sys.exit(0 if float(\"$rate\") >= 0.9 else 1)"'
check "no loop errors (got $errors)" '[[ $errors == 0 ]]'
moved=$(python3 -c 'import sys,math; a=[float(x.rstrip("d")) for x in sys.argv[1].strip("[]").split(", ")]; b=[float(x.rstrip("d")) for x in sys.argv[2].strip("[]").split(", ")]; print(round(math.dist([a[0],a[2]],[b[0],b[2]]),2))' "$before" "$after")
check "player moved horizontally (${moved} blocks)" 'python3 -c "import sys; sys.exit(0 if float(\"$moved\") >= 2 else 1)"'
m5java=$(M5 "pgrep -fl java || true")
check "no java on the M5" '[[ -z ${m5java//[[:space:]]/} ]]'
exit $fail
