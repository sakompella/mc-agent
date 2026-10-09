#!/usr/bin/env bash
# Persistent Minecraft stack on this Mac: dedicated server + hidden client, as user LaunchAgents.
# Usage: tools/mc.sh up | reset | down | status | logs [-f] [server|client|guard]
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
RUN=$ROOT/run
DOMAIN=gui/$(id -u)
AGENTS_DIR=$HOME/Library/LaunchAgents
BRIDGE=http://127.0.0.1:8766
PLAYER=$(cat "$ROOT/client/player_name.txt")
RCON="python3 $ROOT/bench/rcon.py"
# Open plains with a clear view (seed 424242), chosen from frames in logs/scene/grid2.jpg.
SPAWN_XYZ="900 77 101"
SPAWN_POSE="900.5 77 101.5 0 5"

label() { echo "dev.clef.mc.$1"; }
is_loaded() { launchctl print "$DOMAIN/$(label "$1")" >/dev/null 2>&1; }
guard_log() { ls -t "$ROOT"/logs/hidden-client/guard-world-*.jsonl 2>/dev/null | head -1; }

bridge_get() {  # path; the token goes through a header file descriptor, not argv
  curl -s -m 5 -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$RUN/bridge-token")") "$BRIDGE$1"
}

load_agent() {
  local plist=$RUN/launchd/$(label "$1").plist
  ln -sf "$plist" "$AGENTS_DIR/$(label "$1").plist"
  is_loaded "$1" || launchctl bootstrap "$DOMAIN" "$AGENTS_DIR/$(label "$1").plist"
}

unload_agent() {
  is_loaded "$1" && launchctl bootout "$DOMAIN/$(label "$1")" || true
  rm -f "$AGENTS_DIR/$(label "$1").plist"
}

agent_pid() { launchctl print "$DOMAIN/$(label "$1")" 2>/dev/null | awk '/^\tpid = /{print $3}'; }

wait_for() {  # seconds, description, command...
  local limit=$1 what=$2; shift 2
  for _ in $(seq "$limit"); do "$@" && return 0; sleep 1; done
  echo "timed out waiting for $what" >&2; return 1
}

server_done() { [[ $ROOT/server/logs/latest.log -nt $RUN/.server-start ]] && grep -q 'Done (' "$ROOT/server/logs/latest.log"; }
bridge_up() { bridge_get /health | grep -q '"ok":true'; }

set_scene() {
  for cmd in "time set noon" "weather clear" "difficulty peaceful" "gamerule spawn_mobs false" "gamerule advance_time false" "gamerule advance_weather false" "setworldspawn $SPAWN_XYZ"; do
    echo "rcon: $cmd -> $($RCON "$cmd")"
  done
}

cmd_up() {
  mkdir -p "$RUN/logs"
  python3 "$ROOT/tools/mc_plists.py" >/dev/null
  if [[ -f $RUN/guard-breach.json ]]; then
    echo "clearing an earlier guard breach record:"; head -c 200 "$RUN/guard-breach.json"; echo
    mv "$RUN/guard-breach.json" "$RUN/guard-breach.previous.json"
  fi
  touch "$RUN/.server-start"
  if "$ROOT/server/run.sh" status >/dev/null; then
    echo "server already running"; touch -t 200001010000 "$RUN/.server-start"
  else
    [[ -f $RUN/logs/server.out ]] && mv "$RUN/logs/server.out" "$RUN/logs/server.out.1"
    load_agent server
    launchctl kickstart "$DOMAIN/$(label server)"
  fi
  wait_for 240 "server Done" server_done
  set_scene
  if [[ -n $(agent_pid client || true) ]]; then
    echo "client already running"
  else
    load_agent client
    launchctl kickstart -k "$DOMAIN/$(label client)"
  fi
  wait_for 180 "bridge /health" bridge_up
  wait_for 60 "player online" player_online
  place_player
  echo "up. bridge: $BRIDGE (token: $RUN/bridge-token)"
}

player_online() { $RCON "list" | grep -q "$PLAYER"; }

place_player() {
  echo "rcon: $($RCON "spawnpoint $PLAYER $SPAWN_XYZ")"
  echo "rcon: $($RCON "tp $PLAYER $SPAWN_POSE")"
}

cmd_down() {
  unload_agent client
  pkill -f 'tools/guard/guard' 2>/dev/null || true
  pkill -9 -f 'clef.handshake=' 2>/dev/null || true  # a game left behind by a dead guard
  "$ROOT/server/run.sh" stop || true
  unload_agent server
  echo down
}

cmd_status() {
  for name in server client; do
    echo "== $name (launchd)"
    launchctl print "$DOMAIN/$(label "$name")" 2>/dev/null | grep -E '^\s(state|pid|last exit code|runs) =' || echo "  not loaded"
  done
  echo "== server"; "$ROOT/server/run.sh" status || true
  echo "== bridge /health"; bridge_get /health || echo "unreachable"; echo
  echo "== client memory"; tail -n 3 "$RUN/logs/client-rss.log" 2>/dev/null || echo "  no samples yet"
  echo "== guard"
  local log; log=$(guard_log)
  if [[ -n $log ]]; then
    echo "  $log ($(du -h "$log" | cut -f1))"
    tail -n 4 "$log" | cut -c1-300
  else echo "  no guard log"; fi
  [[ -f $RUN/guard-breach.json ]] && { echo "!! GUARD BREACH:"; head -c 300 "$RUN/guard-breach.json"; echo; }
  return 0
}

cmd_logs() {
  local follow=() which=all
  [[ ${1:-} == -f ]] && { follow=(-F); shift; }
  which=${1:-all}
  local files=()
  case $which in
    server) files=("$RUN/logs/server.out") ;;
    client) files=("$RUN/logs/client.log") ;;
    guard) files=("$(guard_log)") ;;
    all) files=("$RUN/logs/server.out" "$RUN/logs/client.log" "$(guard_log)") ;;
    *) echo "unknown log: $which" >&2; exit 2 ;;
  esac
  tail -n 20 ${follow[@]+"${follow[@]}"} "${files[@]}"
}

case ${1:-} in
  up) cmd_up ;;
  reset) place_player ;;
  down) cmd_down ;;
  status) cmd_status ;;
  logs) shift; cmd_logs "$@" ;;
  *) echo "usage: $0 up | reset | down | status | logs [-f] [server|client|guard]" >&2; exit 2 ;;
esac
