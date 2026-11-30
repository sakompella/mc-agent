#!/usr/bin/env bash
# Many clients on one server: one command adds, removes or lists a player's hidden client on a Mac (RUNBOOK.md, "Many clients").
# Usage: tools/clients.sh add NAME --server SET --host SET [--player P]   a player NAME (or P) on SET's server, its client on the Mac that set HOST uses
#        tools/clients.sh new-set NAME --host SET [--max-players N]   a new set: a server on the server host (own world, ports, RCON password) and its player's client on that Mac
#        tools/clients.sh remove NAME                          stop the client and tunnel and delete the player's files (a new-set's server and world too)
#        tools/clients.sh rename SET NAME                      the player of set SET (made by `add`) plays as NAME from now on: its client restarts under the new name
#        tools/clients.sh list                                 the players made by `add`
#        tools/clients.sh game-forward SERVER_SET HOST_SET     make SERVER_SET's game port reachable on HOST_SET's Mac (`add` checks and says when it is not)
#        tools/clients.sh sync HOST_SET                        copy this checkout's tools/mc.sh and tools/src to HOST_SET's Mac checkout
# NAME is the set's name and, for `add`, its player's too unless --player gives another; `rename` changes the player's later (3 to 16 letters, digits or _). The server set is where the world is; the host set is any
# set whose client runs on the Mac (it supplies the ssh command, checkout, launcher and tunnel target). Needs bun (or `nix develop -c`).
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SETS=$ROOT/run/sets
FIRST_BRIDGE_PORT=8800
ENV_FILE=${LAMO_ENV:-$HOME/lamo/env.sh}
WRAPPER=(); [[ -f $ENV_FILE ]] && WRAPPER=("$ROOT/tools/with-env.sh" "$ENV_FILE")  # the units run with the host's environment, as the boot units do
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}

die() { echo "clients.sh: $*" >&2; exit 2; }

bun_path() { type -P bun || SERVER_DIR=$ROOT/server "$ROOT/server/run.sh" bun-path; }

# The value of KEY in a settings file, read as bash reads it (the files are sourced by tools/mc.sh).
# shellcheck source=/dev/null
get() { (set +u; source "$1"; eval "printf %s \"\${$2-}\""); }

set_file() { [[ $1 =~ ^[A-Za-z0-9_]{1,16}$ ]] || die "not a set name: $1"; echo "$SETS/$1.env"; }

require_set() { [[ -f $(set_file "$1") ]] || die "set $1 has no settings file $SETS/$1.env"; }

# Run a command on the Mac's host (MC_CLIENT_SSH is a command line: word-split on purpose).
on_host() { local ssh=$1; shift; $ssh "$*"; }

rcon() { LAMO_SET=$1 "$(bun_path)" "$ROOT/tools/src/rcon.ts" "${@:2}"; }

# The lowest number from $2 that no set file gives KEY $1.
next_free() {
  local used port
  used=$(grep -h "^$1=" "$SETS"/*.env | cut -d= -f2 | tr -d '"')
  for ((port = $2; ; port++)); do grep -qx "$port" <<< "$used" || { echo "$port"; return; }; done
}

secret() { head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '='; }

wait_for() {  # seconds, description, command...
  local limit=$1 what=$2; shift 2
  for _ in $(seq "$limit"); do "$@" && return 0; sleep 1; done
  echo "timed out waiting for $what" >&2; return 1
}

health() { curl -s -m 5 -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$(get "$(set_file "$1")" MC_CLIENT_TOKEN_FILE)")") "http://127.0.0.1:$(get "$(set_file "$1")" MC_CLIENT_PORT)/health" | grep -q '"ok":true'; }

cmd_add() {
  local name=${1:-} server='' host='' player=''
  [[ $name =~ ^[A-Za-z0-9_]{3,16}$ ]] || die "add NAME --server SET --host SET: NAME is 3 to 16 letters, digits or _"
  shift
  while (($#)); do
    case $1 in
      --server) server=${2:?--server needs a set}; shift 2 ;;
      --host) host=${2:?--host needs a set}; shift 2 ;;
      --player) player=${2:?--player needs a name}; shift 2 ;;
      *) die "unknown option $1" ;;
    esac
  done
  [[ -n $server && -n $host ]] || die "add needs --server SET and --host SET"
  player=${player:-$name}
  [[ $player =~ ^[A-Za-z0-9_]{3,16}$ ]] || die "--player is 3 to 16 letters, digits or _"
  ! grep -lx "MC_PLAYER=$player" "$SETS"/*.env > /dev/null || die "another set plays as $player"
  [[ $server != "$name" ]] || die "$name cannot be a player of its own server; see new-set"
  require_set "$server"
  [[ ! -e $SETS/$name.env ]] || die "set $name exists; remove it first"
  require_set "$host"
  exec 9> "$ROOT/run/clients.lock"; flock 9  # one at a time: the port choice and the first-run setup of the game files do not share
  provision "$name" "$server" "$host" "$player"
}

cmd_rename() {
  local set=${1:-} name=${2:-} file server ssh dir sync_dir old
  [[ $name =~ ^[A-Za-z0-9_]{3,16}$ ]] || die "rename SET NAME: NAME is 3 to 16 letters, digits or _"
  file=$(set_file "$set")
  [[ -f $file ]] || die "no set $set"
  server=$(get "$file" MC_PLAYER_OF)
  [[ -n $server ]] || die "$set was not made by clients.sh add"
  old=$(get "$file" MC_PLAYER)
  [[ $old != "$name" ]] || die "$set already plays as $name"
  ! grep -lx "MC_PLAYER=$name" "$SETS"/*.env > /dev/null || die "another set plays as $name"
  ssh=$(get "$file" MC_CLIENT_SSH)
  dir=$(get "$file" MC_CLIENT_DIR)
  sync_dir=$(get "$file" MC_CLIENT_SYNC_DIR); sync_dir=${sync_dir:-$dir}
  exec 9> "$ROOT/run/clients.lock"; flock 9
  "$ROOT/tools/mc.sh" --set "$set" stop-client || echo "stop-client failed; going on" >&2
  rcon "$server" "kick $old" > /dev/null 2>&1 || true
  rcon "$server" "whitelist remove $old" > /dev/null 2>&1 || true
  rcon "$server" "whitelist add $name" > /dev/null
  sed -i "s/^MC_PLAYER=.*/MC_PLAYER=$name/" "$file"
  # the Mac's copy of the settings, and the client's game directory, which keeps its options and caches under the player's name
  on_host "$ssh" "umask 077; sed 's/^MC_PLAYER=.*/MC_PLAYER=$name/' $sync_dir/run/sets/$set.env > $sync_dir/run/sets/$set.env.new && mv $sync_dir/run/sets/$set.env.new $sync_dir/run/sets/$set.env && { [[ -e $sync_dir/run/client/$name || ! -e $sync_dir/run/client/$old ]] || mv $sync_dir/run/client/$old $sync_dir/run/client/$name; }"
  "$ROOT/tools/mc.sh" --set "$set" start-client
  wait_for 180 "the bridge of $set" health "$set"
  joined() { rcon "$server" list | grep -qw -- "$name"; }
  wait_for 90 "$name to join $server" joined
  echo "renamed: set $set plays as $name on $server (was $old)"
}

cmd_new_set() {
  local name=${1:-} host='' max=8
  [[ $name =~ ^[A-Za-z0-9_]{3,16}$ ]] || die "new-set NAME --host SET: NAME is 3 to 16 letters, digits or _"
  shift
  while (($#)); do
    case $1 in
      --host) host=${2:?--host needs a set}; shift 2 ;;
      --max-players) max=${2:?--max-players needs a number}; shift 2 ;;
      *) die "unknown option $1" ;;
    esac
  done
  [[ -n $host ]] || die "new-set needs --host SET"
  [[ ! -e $SETS/$name.env ]] || die "set $name exists; remove it first"
  require_set "$host"
  exec 9> "$ROOT/run/clients.lock"; flock 9
  (
    umask 077
    {
      echo "# set $name made by tools/clients.sh new-set: its own server on this host, its player's client where set $host's is"
      echo "MC_SERVER_HOST=$(get "$(set_file "$host")" MC_SERVER_HOST)"
      echo "MC_SERVER_PORT=$(next_free MC_SERVER_PORT 25572)"
      echo "MC_RCON_PORT=$(next_free MC_RCON_PORT 25582)"
      echo "MC_BLUEMAP_PORT=$(next_free MC_BLUEMAP_PORT 8107)"
      echo "MC_RCON_PASSWORD=$(secret)"
      echo "MC_SERVER_DIR=$HOME/lamo/server-$name"
      echo "MC_MAX_PLAYERS=$max"
      echo "MC_PLAYER=$name"
      echo "MC_CLIENT_PORT=$(next_free MC_CLIENT_PORT $FIRST_BRIDGE_PORT)"
      echo "MC_CLIENT_TOKEN_FILE=$SETS/$name.token"
    } > "$SETS/$name.env"
    secret > "$SETS/$name.token"
  )
  "$ROOT/tools/mc.sh" --set "$name" sync-server > /dev/null
  systemd-run --user -q --unit "lamo-server-$name" --collect -p Nice=10 -p CPUWeight=50 "${WRAPPER[@]}" "$ROOT/tools/mc.sh" --set "$name" run-server
  wait_for 240 "the server of $name" "$ROOT/tools/mc.sh" --set "$name" wait-server
  provision "$name" "$name" "$host"
}

# Make player $1 of server set $2 with its client where set $3's is (RUNBOOK, "Many clients"). A player of its own server ($1 = $2, from new-set) has its settings file already.
provision() {  # set, server set, host set, player name (the set's name unless given)
  local name=$1 server=$2 host=$3 player=${4:-$1}
  local hostfile ssh dir sync_dir
  hostfile=$(set_file "$host")
  ssh=$(get "$hostfile" MC_CLIENT_SSH)
  dir=$(get "$hostfile" MC_CLIENT_DIR)
  sync_dir=$(get "$hostfile" MC_CLIENT_SYNC_DIR); sync_dir=${sync_dir:-$dir}
  [[ -n $ssh && $(get "$hostfile" MC_CLIENT_PLATFORM) == Darwin ]] || die "set $host does not run its client on a Mac over ssh"

  local port token_file mac_file launcher mac_token game_port server_host server_keys
  token_file=$SETS/$name.token
  if [[ $server == "$name" ]]; then port=$(get "$SETS/$name.env" MC_CLIENT_PORT)  # new-set made them with the server's settings
  else
    port=$(next_free MC_CLIENT_PORT $FIRST_BRIDGE_PORT)
    (umask 077; secret > "$token_file")
  fi
  mac_file=$(mktemp)
  on_host "$ssh" "cat $sync_dir/run/sets/$host.env" > "$mac_file"
  launcher=$(get "$mac_file" MC_CLIENT_LAUNCHER)
  mac_token=$(dirname "$(get "$mac_file" MC_CLIENT_TOKEN_FILE)")/$name.token
  rm -f "$mac_file"
  server_host=$(get "$(set_file "$server")" MC_SERVER_HOST)
  game_port=$(get "$(set_file "$server")" MC_SERVER_PORT)
  server_keys=$(grep -E '^MC_(SERVER_HOST|SERVER_PORT|RCON_PORT|RCON_PASSWORD|SERVER_DIR|SERVER_SSH|SERVER_ENV|BLUEMAP_PORT|MAX_PLAYERS)=' "$(set_file "$server")" || true)

  (
    umask 077
    {
      if [[ $server == "$name" ]]; then echo "# set $name made by tools/clients.sh new-set"; else
        echo "# player $name of set $server's server (tools/clients.sh); its client runs where set $host's does"
        echo "MC_PLAYER_OF=$server"
        server_keys=$(grep -vE '^MC_BLUEMAP_PORT=' <<< "$server_keys")
      fi
      echo "$server_keys"
      echo "MC_PLAYER=$player"
      echo "MC_CLIENT_PORT=$port"
      echo "MC_CLIENT_TOKEN_FILE=$token_file"
      for key in MC_CLIENT_PLATFORM MC_CLIENT_SSH MC_CLIENT_DIR MC_CLIENT_SYNC_DIR MC_TUNNEL_TARGET MC_CONTROL_LEASE_MS; do
        grep -E "^$key=" "$hostfile" || true
      done
    } > "$SETS/$name.env"
  )
  on_host "$ssh" "umask 077; mkdir -p $sync_dir/run/sets; cat > $sync_dir/run/sets/$name.token" < "$token_file"
  {
    echo "MC_SERVER_HOST=127.0.0.1"
    echo "MC_SERVER_PORT=$game_port"
    echo "MC_PLAYER=$player"
    echo "MC_CLIENT_PORT=$port"
    echo "MC_CLIENT_TOKEN_FILE=$mac_token"
    echo "MC_CLIENT_LAUNCHER=$launcher"
  } | on_host "$ssh" "umask 077; cat > $sync_dir/run/sets/$name.env"

  [[ $server == "$name" ]] || rcon "$server" "whitelist add $player" > /dev/null
  on_host "$ssh" "nc -z 127.0.0.1 $game_port" > /dev/null 2>&1 || cmd_game_forward "$server" "$host"
  systemd-run --user -q --unit "lamo-tunnel-$name" --collect -p Restart=on-failure -p RestartSec=15 "${WRAPPER[@]}" "$ROOT/tools/mc.sh" --set "$name" tunnel
  "$ROOT/tools/mc.sh" --set "$name" start-client
  wait_for 180 "the bridge of $name" health "$name"
  joined() { rcon "$server" list | grep -qw -- "$player"; }
  wait_for 90 "$player to join $server" joined
  echo "added $name: $player, player of $server on set $host's Mac, bridge 127.0.0.1:$port, token $token_file (server $server_host:$game_port)"
}

cmd_remove() {
  local name=${1:-} file ssh dir sync_dir server dir_of_server port player
  file=$(set_file "$name")
  [[ -f $file ]] || die "no set $name"
  server=$(get "$file" MC_PLAYER_OF)
  player=$(get "$file" MC_PLAYER)
  [[ -n $server ]] || grep -q 'made by tools/clients.sh new-set' "$file" || die "$name was not made by clients.sh"
  ssh=$(get "$file" MC_CLIENT_SSH)
  dir=$(get "$file" MC_CLIENT_DIR)
  sync_dir=$(get "$file" MC_CLIENT_SYNC_DIR); sync_dir=${sync_dir:-$dir}
  "$ROOT/tools/mc.sh" --set "$name" stop-client || echo "stop-client failed; going on" >&2
  systemctl --user stop "lamo-tunnel-$name.service" 2> /dev/null || true
  if [[ -n $server ]]; then
    rcon "$server" "kick $player" > /dev/null 2>&1 || true
    rcon "$server" "whitelist remove $player" > /dev/null 2>&1 || true
  else  # a new-set's own server: stop it, then delete its world (the directory it made, server-NAME, and no other)
    systemctl --user stop "lamo-server-$name.service" "lamo-game-$name-*.service" 2> /dev/null || true
    if [[ -n $(get "$file" MC_TUNNEL_TARGET) ]]; then  # the VM's socket-proxy units for the game port (game-forward)
      port=$(get "$file" MC_SERVER_PORT)
      on_host "$ssh" "systemctl --user disable --now lamo-game-$port.socket lamo-game-$port.service; rm -f ~/.config/systemd/user/lamo-game-$port.socket ~/.config/systemd/user/lamo-game-$port.service" > /dev/null 2>&1 || true
    fi
    dir_of_server=$(get "$file" MC_SERVER_DIR)
    [[ $dir_of_server == "$HOME/lamo/server-$name" ]] && rm -rf "$dir_of_server"
  fi
  on_host "$ssh" "rm -rf $sync_dir/run/client/$player $sync_dir/run/sets/$name.env $sync_dir/run/sets/$name.token $sync_dir/run/launchd/dev.lamo.mc.$name.client.plist"
  rm -f "$file" "$SETS/$name.token"
  echo "removed $name"
}

cmd_list() {
  local file name
  for file in "$SETS"/*.env; do
    name=$(basename "$file" .env)
    grep -qE '^MC_PLAYER_OF=|made by tools/clients.sh new-set' "$file" || continue
    printf '%s player=%s server=%s bridge=%s tunnel=%s client=%s\n' "$name" "$(get "$file" MC_PLAYER)" "$(get "$file" MC_PLAYER_OF || true)" "$(get "$file" MC_CLIENT_PORT)" \
      "$(systemctl --user is-active "lamo-tunnel-$name.service" 2> /dev/null || true)" "$(health "$name" && echo up || echo down)"
  done
}

cmd_game_forward() {
  local server=${1:?SERVER_SET} host=${2:?HOST_SET} port server_host ssh target
  require_set "$server"; require_set "$host"
  port=$(get "$(set_file "$server")" MC_SERVER_PORT)
  server_host=$(get "$(set_file "$server")" MC_SERVER_HOST)
  ssh=$(get "$(set_file "$host")" MC_CLIENT_SSH)
  target=$(get "$(set_file "$host")" MC_TUNNEL_TARGET)
  if [[ -n $target ]]; then  # a Mac behind a Lima VM: a socket-proxy unit in the VM, which Lima forwards to the Mac
    local socket service
    socket=$(printf '[Unit]\nDescription=game port %s on loopback, forwarded to %s over the tailnet\n[Socket]\nListenStream=127.0.0.1:%s\n[Install]\nWantedBy=sockets.target\n' "$port" "$server_host" "$port")
    service=$(printf '[Unit]\nDescription=game port %s proxy to %s\nRequires=lamo-game-%s.socket\nAfter=lamo-game-%s.socket\n[Service]\nExecStart=/usr/lib/systemd/systemd-socket-proxyd %s:%s\nMemoryMax=64M\nNice=10\n' "$port" "$server_host" "$port" "$port" "$server_host" "$port")
    printf '%s\n' "$socket" | on_host "$ssh" "mkdir -p ~/.config/systemd/user && cat > ~/.config/systemd/user/lamo-game-$port.socket"
    printf '%s\n' "$service" | on_host "$ssh" "cat > ~/.config/systemd/user/lamo-game-$port.service"
    on_host "$ssh" "systemctl --user daemon-reload && systemctl --user enable --now lamo-game-$port.socket"
  else  # a Mac the server host reaches directly: its ssh forwards the port to the Mac's loopback
    read -ra ssh_command <<< "$ssh"
    systemd-run --user -q --unit "lamo-game-$server-$host" --collect -p Restart=on-failure -p RestartSec=15 "${ssh_command[0]}" -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
      -R "127.0.0.1:$port:$server_host:$port" "${ssh_command[@]:1}"
  fi
  echo "game port $port of $server forwarded to set $host's Mac"
}

cmd_sync() {
  local host=${1:?HOST_SET} file ssh dir sync_dir
  require_set "$host"
  file=$(set_file "$host")
  ssh=$(get "$file" MC_CLIENT_SSH)
  dir=$(get "$file" MC_CLIENT_DIR)
  sync_dir=$(get "$file" MC_CLIENT_SYNC_DIR); sync_dir=${sync_dir:-$dir}
  git -C "$ROOT" ls-files -z tools/mc.sh tools/src | tar -C "$ROOT" -cf - --null -T - | on_host "$ssh" "tar -xf - -C $sync_dir"
  echo "tools/mc.sh and tools/src copied to set $host's Mac checkout"
}

case ${1:-} in
  add) shift; cmd_add "$@" ;;
  new-set) shift; cmd_new_set "$@" ;;
  remove) shift; cmd_remove "$@" ;;
  rename) shift; cmd_rename "$@" ;;
  list) cmd_list ;;
  game-forward) shift; cmd_game_forward "$@" ;;
  sync) shift; cmd_sync "$@" ;;
  *) sed -n '2,12p' "$0" >&2; exit 2 ;;
esac
