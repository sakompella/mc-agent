#!/usr/bin/env bash
# Persistent Minecraft stack. The hidden client runs on this Mac as a user LaunchAgent. Settings come from run/site.env, or for
# set NAME (--set NAME, else LAMO_SET=NAME) from run/sets/NAME.env (run/set.env.example): a server and a client with its own player, ports and token.
# With MC_CLIENT_SSH and MC_CLIENT_PLATFORM=Darwin, client commands go to the remote checkout's named launchd client.
# With MC_CLIENT_SSH set otherwise, the client runs on the Linux host it reaches (server-box), in cage, through client/linux/run.sh in the
# checkout MC_CLIENT_DIR there (git is its sync; the mod jar is built there with run.sh build-mod). On a Linux host without MC_CLIENT_SSH it
# runs through this checkout's client/linux/run.sh. MC_CLIENT_ENV, MC_CLIENT_NODE, MC_CLIENT_PORT and MC_CLIENT_TOKEN_FILE are the env file
# to source, the render node number, the bridge port and the token file. The guard and client memory log are Mac-only.
# With MC_SERVER_SSH set, the dedicated server runs on the Linux host it reaches,
# with the copy of server/run.sh that sync-server put in ~/$MC_SERVER_DIR/server there.
# Without it, the server runs on this Mac: this checkout's server/run.sh with its files in $MC_SERVER_DIR/server (default: this checkout).
# MC_SERVER_ENV names a file on the ssh host that every command there sources first (server-box: lamo/env.sh, which keeps caches
# and temp files under one directory).
# sync-server makes a server directory from what is in git plus run/site.env (the Paper jar, config, whitelist, telemetry plugin);
# up does it first when the server is not running, so a clean checkout plus run/site.env is enough.
# Usage: tools/mc.sh [--set NAME] up | reset | down | status | start-client | stop-client | restart-client | sync-server [DIR] | logs [-f] [server|client|guard]
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
RUN=$ROOT/run
DOMAIN=gui/$(id -u)
AGENTS_DIR=$HOME/Library/LaunchAgents
BRIDGE=http://127.0.0.1:8766
RCON="python3 $ROOT/bench/rcon.py"
if [[ ${1:-} == --set ]]; then
  [[ -n ${2:-} ]] || { echo "--set needs a set name" >&2; exit 2; }
  LAMO_SET=$2
  shift 2
fi
export LAMO_SET=${LAMO_SET:-lamo}  # bench/site_env.py and client/linux/run.sh read the same set
[[ $LAMO_SET =~ ^[A-Za-z0-9_]{1,16}$ ]] || { echo "a set name is 1 to 16 letters, digits or _: $LAMO_SET" >&2; exit 2; }
SITE_FILE=$RUN/site.env
if [[ $LAMO_SET != lamo ]]; then
  SITE_FILE=$RUN/sets/$LAMO_SET.env
  [[ -f $SITE_FILE ]] || { echo "set $LAMO_SET has no settings file $SITE_FILE (keys in run/set.env.example)" >&2; exit 2; }
fi
# The settings file is untracked; its keys are in run/site.env.example and run/set.env.example.
# shellcheck source=/dev/null
[[ -f $SITE_FILE ]] && source "$SITE_FILE"
PLAYER=${MC_PLAYER:-$(cat "$ROOT/client/player_name.txt")}
# Open plains with a clear view (seed 424242), chosen from frames in logs/scene/grid2.jpg.
SPAWN_XYZ="900 77 101"
SPAWN_POSE="900.5 77 101.5 0 5"

label() { if [[ $LAMO_SET == lamo ]]; then echo "dev.lamo.mc.$1"; else echo "dev.lamo.mc.$LAMO_SET.$1"; fi; }

quoted() { printf %q "$1"; }

if [[ -n ${MC_SERVER_SSH:-} ]]; then  # word-split on purpose: MC_SERVER_SSH is a command line
  on_server() { $MC_SERVER_SSH "${MC_SERVER_ENV:+. $(quoted "$MC_SERVER_ENV") && }$*"; }
fi

if [[ -n ${MC_SERVER_SSH:-} ]]; then
  MC_SERVER_DIR=${MC_SERVER_DIR:?MC_SERVER_DIR must name the server directory on the ssh host}
  SERVER=$(quoted "$MC_SERVER_DIR/server")  # quoted for the shell on the server, which reads the on_server strings
  run_sh() { on_server "bash $SERVER/run.sh $*"; }  # the copy sync-server put there; its server directory is its own directory
  server_where="server/run.sh over ssh"
  server_start() { if run_sh status >/dev/null; then echo "server already running"; else cmd_sync_server; run_sh start paper; fi; }
  server_stop() { run_sh stop; }
  server_state() { echo "  $(run_sh status)"; }
  console_log() { echo "$SERVER/logs/console-\$(cat $SERVER/.variant).log"; }  # run.sh truncates it on each start
  server_log() { on_server "cat $(console_log)"; }
  server_tail() { on_server "tail -n 20 ${1:+-F} $(console_log)"; }
else
  MC_SERVER_DIR=${MC_SERVER_DIR:-$ROOT}
  SERVER=$MC_SERVER_DIR/server
  on_server() { bash -c "$*"; }
  run_sh_in() { local dir=$1; shift; SERVER_DIR=$dir "$ROOT/server/run.sh" "$@"; }
  run_sh() { run_sh_in "$SERVER" "$@"; }
  server_where="server/run.sh on this Mac"
  server_start() { if run_sh status >/dev/null; then echo "server already running"; else cmd_sync_server; run_sh start paper; fi; }
  server_stop() { run_sh stop; }
  server_state() { echo "  $(run_sh status)"; }
  console_log() { echo "$SERVER/logs/console-$(cat "$SERVER/.variant").log"; }  # run.sh truncates it on each start
  server_log() { cat "$(console_log)"; }
  server_tail() { tail -n 20 ${1:+-F} "$(console_log)"; }
fi
if [[ -n ${MC_CLIENT_SSH:-} && ${MC_CLIENT_PLATFORM:-Linux} == Darwin ]]; then
  CLIENT_WITHOUT_LOCAL_GUARD=1
  CLIENT_DIR=${MC_CLIENT_DIR:?MC_CLIENT_DIR must name the checkout on the client host}
  client_where="launchd on the client host over ssh"
  bridge_where="127.0.0.1:${MC_CLIENT_PORT:-8766} through the SSH tunnel"
  client_run() { $MC_CLIENT_SSH "cd $(quoted "$CLIENT_DIR") && bash tools/mc.sh --set $(quoted "$LAMO_SET") $1"; }
  client_prepare() { :; }
  client_start() { client_run start-client; }
  client_stop() { client_run stop-client; }
  client_restart() { client_stop; client_start; }
  client_state() { client_run client-status; }
  client_tail() { $MC_CLIENT_SSH "tail -n 20 ${1:+-F }$(quoted "$CLIENT_DIR/run/client/$PLAYER/logs/client.log")"; }
  BRIDGE=http://127.0.0.1:${MC_CLIENT_PORT:-8766}
  bridge_health() { bridge_get /health; }
elif [[ -n ${MC_CLIENT_SSH:-} || $(uname -s) == Linux ]]; then
  CLIENT_WITHOUT_LOCAL_GUARD=1
  if [[ -n ${MC_CLIENT_SSH:-} ]]; then  # word-split on purpose: MC_CLIENT_SSH is a command line
    CLIENT_DIR=${MC_CLIENT_DIR:?MC_CLIENT_DIR must name the checkout on the client host}
    on_client() { $MC_CLIENT_SSH "${MC_CLIENT_ENV:+. $(quoted "$MC_CLIENT_ENV") && }$*"; }
    client_where="cage on the client host over ssh"
  else
    CLIENT_DIR=$ROOT
    on_client() { bash -c "$*"; }
    client_where="cage on this host"
  fi
  token_option=${MC_CLIENT_TOKEN_FILE:+ --token-file $(quoted "$MC_CLIENT_TOKEN_FILE")}
  client_run() { local verb=$1; shift; on_client "bash $(quoted "$CLIENT_DIR/client/linux/run.sh") $verb --name $PLAYER --port ${MC_CLIENT_PORT:-8766}$token_option${*:+ $*}"; }
  client_prepare() { :; }
  bridge_where="127.0.0.1:${MC_CLIENT_PORT:-8766} on the client host (token: ${MC_CLIENT_TOKEN_FILE:-run/client/$PLAYER/bridge-token} there)"
  client_start() {
    if client_run status >/dev/null; then echo "client already running"
    else client_run start --node "${MC_CLIENT_NODE:-128}" --server "${MC_SERVER_HOST:-127.0.0.1}:${MC_SERVER_PORT:-25565}"; fi
  }
  client_stop() { client_run stop; }
  client_restart() { client_run stop; client_start; }
  client_state() { echo "  $(client_run status)"; }
  client_tail() { on_client "tail -n 20 ${1:+-F }$(quoted "$CLIENT_DIR/run/client/$PLAYER/client.log")"; }  # $1 non-empty: follow
  bridge_health() { client_run health; }
else
  client_where="launchd"
  BRIDGE=http://127.0.0.1:${MC_CLIENT_PORT:-8766}
  bridge_where="$BRIDGE (token: ${MC_CLIENT_TOKEN_FILE:-$RUN/bridge-token})"
  if [[ $LAMO_SET != lamo ]]; then RUN=$ROOT/run/client/$PLAYER; fi
  client_prepare() {
    if [[ -n $(agent_pid client || true) ]]; then return 0; fi
    if [[ $LAMO_SET != lamo ]]; then
      uptime
      memory_pressure | tail -n 1
      nice -n 10 python3 "$ROOT/client/setup_instances.py" --instance sodium-min --dest "$RUN/instance" --port "${MC_CLIENT_PORT:?}" --token-file "${MC_CLIENT_TOKEN_FILE:?}"
    fi
    python3 "$ROOT/tools/mc_plists.py" >/dev/null
  }
  client_start() {
    if [[ $LAMO_SET == lamo ]]; then retire_old_agent; fi
    if [[ -n $(agent_pid client || true) ]]; then
      echo "client already running"
    else
      if python3 -c 'import socket, sys; s = socket.socket(); s.settimeout(1); sys.exit(s.connect_ex(("127.0.0.1", int(sys.argv[1]))))' "${MC_CLIENT_PORT:-8766}"; then
        local pid
        pid=$(lsof -nP -tiTCP:"${MC_CLIENT_PORT:-8766}" -sTCP:LISTEN 2>/dev/null || true)
        echo "BridgePortInUse: set $LAMO_SET port ${MC_CLIENT_PORT:-8766}${pid:+ PID $pid}; refusing to start another client" >&2
        return 1
      fi
      load_agent client
      launchctl kickstart -k "$DOMAIN/$(label client)"
    fi
  }
  client_restart() {
    if [[ $LAMO_SET == lamo ]]; then launchctl kickstart -k "$DOMAIN/$(label client)"
    else client_stop; client_prepare; client_start; fi
  }
  client_stop() {
    unload_agent client
    if [[ $LAMO_SET == lamo ]]; then retire_old_agent; fi
  }
  client_state() { launchctl print "$DOMAIN/$(label client)" 2>/dev/null | grep -E '^\s(state|pid|last exit code|runs) =' || echo "  not loaded"; }
  client_tail() { tail -n 20 ${1:+-F} "$RUN/logs/client.log"; }
  bridge_health() { bridge_get /health; }
fi
is_loaded() { launchctl print "$DOMAIN/$(label "$1")" >/dev/null 2>&1; }
guard_log() { ls -t "$ROOT"/logs/hidden-client/guard-world-*.jsonl 2>/dev/null | head -1; }

bridge_get() {  # path; the token goes through a header file descriptor, not argv
  curl -s -m 5 -H @<(printf 'Authorization: Bearer %s\n' "$(cat "${MC_CLIENT_TOKEN_FILE:-$RUN/bridge-token}")") "$BRIDGE$1"
}

load_agent() {
  local plist=$ROOT/run/launchd/$(label "$1").plist
  mkdir -p "$AGENTS_DIR"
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

server_done() { server_log | grep 'Done (' >/dev/null; }  # grep -q would close the pipe early; pipefail then fails
bridge_up() { bridge_health | grep -q '"ok":true'; }

# Force-loaded chunks keep ticking; a killed eval_gen or live_eval leaves its arenas loaded (3072 chunks once cost ~7 ms per tick).
set_scene() {
  for cmd in "forceload remove all" "time set noon" "weather clear" "difficulty peaceful" "gamerule spawn_mobs false" "gamerule advance_time false" "gamerule advance_weather false" "setworldspawn $SPAWN_XYZ"; do
    echo "rcon: $cmd -> $($RCON "$cmd")"
  done
}

cmd_up() {
  mkdir -p "$RUN/logs"
  if [[ -f $RUN/guard-breach.json ]]; then
    echo "clearing an earlier guard breach record:"; head -c 200 "$RUN/guard-breach.json"; echo
    mv "$RUN/guard-breach.json" "$RUN/guard-breach.previous.json"
  fi
  client_prepare
  server_start
  wait_for 240 "server Done" server_done
  set_scene
  client_start
  wait_for 180 "bridge /health" bridge_up
  wait_for 60 "player online" player_online
  place_player
  echo "up. bridge: $bridge_where"
}

player_online() { $RCON "list" | grep -qw -- "$PLAYER"; }  # -w: tb_lamo is not lamo

place_player() {
  echo "rcon: $($RCON "spawnpoint $PLAYER $SPAWN_XYZ")"
  echo "rcon: $($RCON "tp $PLAYER $SPAWN_POSE")"
}

cmd_down() {
  local client_status=0
  client_stop || { client_status=$?; echo "client stop failed (exit $client_status); stopping the server anyway" >&2; }
  server_stop
  if [[ $(uname -s) == Darwin && $LAMO_SET == lamo ]]; then unload_agent server; fi
  echo down
  return "$client_status"
}

cmd_status() {
  echo "== client ($client_where)"
  client_state
  echo "== server ($server_where)"
  server_state
  echo "== server address"; echo "  ${MC_SERVER_HOST:-127.0.0.1}:${MC_SERVER_PORT:-25565}"
  echo "== bridge /health"; bridge_health || echo "unreachable"; echo
  [[ -z ${CLIENT_WITHOUT_LOCAL_GUARD:-} ]] || return 0  # the memory log and the guard are Mac-only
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

case $(uname -s) in
  Darwin) sha256_of() { shasum -a 256 | cut -d' ' -f1; } ;;
  *) sha256_of() { sha256sum | cut -d' ' -f1; } ;;
esac

# Build the lamo-telemetry plugin (the jar is reproducible), copy it next to its sha256 check, then move it into
# plugins/ in one rename so a running server never sees a half-written jar. Paper loads it on the next restart.
install_plugin() {
  local src=$ROOT/server-plugin/lamo-telemetry plugins sha remote_sha
  plugins=$(quoted "$1/plugins")  # quoted for the shell on the server, which reads the on_server strings
  (cd "$src" && ./gradlew --no-daemon -q jar)
  sha=$(sha256_of < "$src/build/libs/lamo-telemetry.jar")
  on_server "mkdir -p $plugins/LamoTelemetry && cat > $plugins/lamo-telemetry.jar.new" < "$src/build/libs/lamo-telemetry.jar"
  remote_sha=$(on_server "sha256sum $plugins/lamo-telemetry.jar.new 2>/dev/null || shasum -a 256 $plugins/lamo-telemetry.jar.new" | cut -d' ' -f1)
  if [[ $remote_sha != "$sha" ]]; then
    on_server "rm -f $plugins/lamo-telemetry.jar.new"
    echo "lamo-telemetry sha256 mismatch: built $sha, server copy $remote_sha" >&2; return 1
  fi
  on_server "mv $plugins/lamo-telemetry.jar.new $plugins/lamo-telemetry.jar"
  printf '%s\n' "$PLAYER" | on_server "cat > $plugins/LamoTelemetry/player_name.txt"
  echo "lamo-telemetry.jar sha256 $sha (restart the server to load a changed jar)"
}

# The files the server side needs from the checkout, laid out as in the repo under $MC_SERVER_DIR on the ssh host: server/, the
# site.env reader setup_server.py imports, and the four site.env keys server.properties is made from (mode 600: one is the RCON password),
# with the set's MC_PLAYER for the whitelist.
export_to_server() {
  local dir; dir=$(quoted "$MC_SERVER_DIR")
  git -C "$ROOT" ls-files -z server bench/site_env.py | COPYFILE_DISABLE=1 tar -C "$ROOT" --no-xattrs -cf - --null -T - |
    on_server "mkdir -p $dir && tar -xf - -C $dir"
  grep -E '^MC_(SERVER_HOST|SERVER_PORT|RCON_PORT|RCON_PASSWORD|PLAYER|BLUEMAP_PORT)=' "$SITE_FILE" |
    on_server "mkdir -p $dir/run && umask 077 && cat > $dir/run/site.env"
}

# Make a server directory from what is in git plus run/site.env: the pinned Paper jar, server.properties, whitelist, tracked config
# and the lamo-telemetry plugin. DIR defaults to $MC_SERVER_DIR/server (over ssh, a path relative to the remote user's home). Worlds,
# logs and anything else already in DIR stay. Safe to repeat. Over ssh it first copies the tracked files there (export_to_server).
# Over ssh DIR is not a choice: the server runs in ~/$MC_SERVER_DIR/server.
cmd_sync_server() {
  local dir=${1:-$MC_SERVER_DIR/server}
  if [[ -n ${MC_SERVER_SSH:-} ]]; then
    [[ $dir == "$MC_SERVER_DIR/server" ]] || { echo "over ssh the server directory is $MC_SERVER_DIR/server, where the server runs; not $dir" >&2; return 2; }
    export_to_server
    on_server "SERVER_DIR=$(quoted "$dir") bash $(quoted "$MC_SERVER_DIR/server/run.sh") setup"
  else
    run_sh_in "$dir" setup
  fi
  install_plugin "$dir"
  echo synced
}

cmd_logs() {
  local follow=() which=all
  [[ ${1:-} == -f ]] && { follow=(-F); shift; }
  which=${1:-all}
  local files=()
  case $which in
    server) server_tail ${follow[@]+follow}; return ;;
    client) client_tail ${follow[@]+follow}; return ;;
    guard) files=("$(guard_log)") ;;
    all) [[ -z ${CLIENT_WITHOUT_LOCAL_GUARD:-} ]] || { client_tail ${follow[@]+follow}; return; }
         files=("$RUN/logs/client.log" "$(guard_log)") ;;
    *) echo "unknown log: $which" >&2; exit 2 ;;
  esac
  tail -n 20 ${follow[@]+"${follow[@]}"} "${files[@]}"
}

case ${1:-} in
  up) cmd_up ;;
  reset) place_player ;;
  down) cmd_down ;;
  status) cmd_status ;;
  start-client) client_prepare; client_start ;;
  stop-client) client_stop ;;
  client-status) client_state ;;
  client-health) bridge_health ;;
  restart-client) client_restart ;;
  sync-server) shift; cmd_sync_server "$@" ;;
  logs) shift; cmd_logs "$@" ;;
  *) echo "usage: $0 [--set NAME] up | reset | down | status | start-client | stop-client | restart-client | sync-server [DIR] | logs [-f] [server|client|guard]" >&2; exit 2 ;;
esac
