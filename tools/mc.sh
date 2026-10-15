#!/usr/bin/env bash
# Persistent Minecraft stack. The hidden client runs on this Mac as a user LaunchAgent. The dedicated server
# runs in the Linux VM as a systemd user unit, reached over ssh. Settings come from run/site.env.
# Usage: tools/mc.sh up | reset | down | status | sync-server | logs [-f] [server|client|guard]
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
RUN=$ROOT/run
DOMAIN=gui/$(id -u)
AGENTS_DIR=$HOME/Library/LaunchAgents
BRIDGE=http://127.0.0.1:8766
PLAYER=$(cat "$ROOT/client/player_name.txt")
RCON="python3 $ROOT/bench/rcon.py"
[[ -f $RUN/site.env ]] && source "$RUN/site.env"
: "${MC_SERVER_SSH:?set MC_SERVER_SSH in run/site.env (see run/site.env.example)}"
MC_SERVER_DIR=${MC_SERVER_DIR:-clef-server}
UNIT=${MC_SERVER_UNIT:-clef-mc.service}
# Open plains with a clear view (seed 424242), chosen from frames in logs/scene/grid2.jpg.
SPAWN_XYZ="900 77 101"
SPAWN_POSE="900.5 77 101.5 0 5"

label() { echo "dev.lamo.mc.$1"; }
vm() { $MC_SERVER_SSH "$@"; }  # word-split on purpose: the value is a command line
sctl() { vm systemctl --user "$@"; }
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

# Before the rename to lamo the client agent was dev.clef.mc.client. Boot it out so two clients never run.
retire_old_agent() {
  local old=dev.clef.mc.client
  launchctl print "$DOMAIN/$old" >/dev/null 2>&1 && launchctl bootout "$DOMAIN/$old" || true
  rm -f "$AGENTS_DIR/$old.plist" "$RUN/launchd/$old.plist"
}

agent_pid() { launchctl print "$DOMAIN/$(label "$1")" 2>/dev/null | awk '/^\tpid = /{print $3}'; }

wait_for() {  # seconds, description, command...
  local limit=$1 what=$2; shift 2
  for _ in $(seq "$limit"); do "$@" && return 0; sleep 1; done
  echo "timed out waiting for $what" >&2; return 1
}

server_log() { vm "journalctl --user -o cat --no-pager _SYSTEMD_INVOCATION_ID=\$(systemctl --user show -p InvocationID --value $UNIT) $*"; }
server_done() { server_log | grep -q 'Done ('; }
bridge_up() { bridge_get /health | grep -q '"ok":true'; }

# Force-loaded chunks keep ticking; a killed eval_gen or live_eval leaves its arenas loaded (3072 chunks once cost ~7 ms per tick).
set_scene() {
  for cmd in "forceload remove all" "time set noon" "weather clear" "difficulty peaceful" "gamerule spawn_mobs false" "gamerule advance_time false" "gamerule advance_weather false" "setworldspawn $SPAWN_XYZ"; do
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
  if [[ $(sctl is-active "$UNIT") == active ]]; then echo "server already running"; else sctl start "$UNIT"; fi
  wait_for 240 "server Done" server_done
  set_scene
  retire_old_agent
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

player_online() { $RCON "list" | grep -qw -- "$PLAYER"; }  # -w: tb_lamo is not lamo

place_player() {
  echo "rcon: $($RCON "spawnpoint $PLAYER $SPAWN_XYZ")"
  echo "rcon: $($RCON "tp $PLAYER $SPAWN_POSE")"
}

cmd_down() {
  unload_agent client
  retire_old_agent
  pkill -f 'tools/guard/guard' 2>/dev/null || true
  pkill -9 -f 'lamo.handshake=' 2>/dev/null || true  # a game left behind by a dead guard
  sctl stop "$UNIT"
  unload_agent server  # an old M4 server agent, from before the server moved to the VM
  echo down
}

cmd_status() {
  echo "== client (launchd)"
  launchctl print "$DOMAIN/$(label client)" 2>/dev/null | grep -E '^\s(state|pid|last exit code|runs) =' || echo "  not loaded"
  echo "== server (systemd in the VM)"
  sctl show "$UNIT" -p ActiveState -p SubState -p MainPID -p NRestarts || echo "  vm unreachable"
  echo "== server address"; echo "  ${MC_SERVER_HOST:-127.0.0.1}:${MC_SERVER_PORT:-25565}"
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

sha256_of() { shasum -a 256 | cut -d' ' -f1; }

# Build the lamo-telemetry plugin (the jar is reproducible), copy it next to its sha256 check, then move it into
# plugins/ in one rename so a running server never sees a half-written jar. Paper loads it on the next restart.
install_plugin() {
  local src=$ROOT/server-plugin/lamo-telemetry plugins=$MC_SERVER_DIR/server/plugins sha remote_sha
  (cd "$src" && ./gradlew --no-daemon -q jar)
  sha=$(sha256_of < "$src/build/libs/lamo-telemetry.jar")
  vm "mkdir -p $plugins/LamoTelemetry && cat > $plugins/lamo-telemetry.jar.new" < "$src/build/libs/lamo-telemetry.jar"
  remote_sha=$(vm "sha256sum $plugins/lamo-telemetry.jar.new" | cut -d' ' -f1)
  if [[ $remote_sha != "$sha" ]]; then
    vm "rm -f $plugins/lamo-telemetry.jar.new"
    echo "lamo-telemetry sha256 mismatch: local $sha, VM $remote_sha" >&2; return 1
  fi
  vm "mv $plugins/lamo-telemetry.jar.new $plugins/lamo-telemetry.jar"
  vm "cat > $plugins/LamoTelemetry/player_name.txt" < "$ROOT/client/player_name.txt"
  echo "lamo-telemetry.jar sha256 $sha (restart the server to load a changed jar)"
}

# Install server/run.sh, the systemd unit and the lamo-telemetry plugin in the VM. Worlds and server.properties are never touched.
cmd_sync_server() {
  vm "cat > $MC_SERVER_DIR/server/run.sh && chmod +x $MC_SERVER_DIR/server/run.sh" < "$ROOT/server/run.sh"
  vm "mkdir -p .config/systemd/user && cat > .config/systemd/user/$UNIT" < "$ROOT/server/clef-mc.service"
  sctl daemon-reload
  install_plugin
  echo synced
}

cmd_logs() {
  local follow=() which=all
  [[ ${1:-} == -f ]] && { follow=(-F); shift; }
  which=${1:-all}
  local files=()
  case $which in
    server) vm journalctl --user -u "$UNIT" -n 20 --no-pager ${follow[@]+-f}; return ;;
    client) files=("$RUN/logs/client.log") ;;
    guard) files=("$(guard_log)") ;;
    all) files=("$RUN/logs/client.log" "$(guard_log)") ;;
    *) echo "unknown log: $which" >&2; exit 2 ;;
  esac
  tail -n 20 ${follow[@]+"${follow[@]}"} "${files[@]}"
}

case ${1:-} in
  up) cmd_up ;;
  reset) place_player ;;
  down) cmd_down ;;
  status) cmd_status ;;
  sync-server) cmd_sync_server ;;
  logs) shift; cmd_logs "$@" ;;
  *) echo "usage: $0 up | reset | down | status | sync-server | logs [-f] [server|client|guard]" >&2; exit 2 ;;
esac
