#!/usr/bin/env bash
# One hidden client under cage on a render node of a Linux host with NixOS's system Mesa, detached like server/run.sh.
# With --renderer llvmpipe it needs no render node: the game draws with the pinned Mesa's software OpenGL and cage with pixman.
# Usage: run.sh setup | build-mod | start | prepare | run | stop | status | health   [--set SET] [--name NAME] [--port PORT] [--node N] [--token-file FILE]
#                                                                      [--server HOST:PORT | --world NAME] [--resolution WIDTHxHEIGHT] [--fps-limit FPS]   (start only)
#                                                                      [--renderer node | llvmpipe]   (start, prepare, run)
#                                                                      [--fast-ticks true | false]   (start, run: the mod's experimental fast ticks, mod/README.md)
# A set is one client with its own player name, bridge port, token and render node. Its files are in run/client/NAME/ (instance/
# is the game directory, run.pid, client.log, cage.log; the directory is also cage's XDG_RUNTIME_DIR).
# --set SET, else LAMO_SET=SET, takes those from the set's settings file (run/site.env for lamo, else run/sets/SET.env; run/set.env.example):
# MC_PLAYER, MC_CLIENT_PORT, MC_CLIENT_NODE, MC_CLIENT_RENDERER, MC_CLIENT_TOKEN_FILE, MC_CLIENT_RESOLUTION, MC_CLIENT_FPS, MC_CLIENT_FAST_TICKS, and MC_SERVER_HOST:MC_SERVER_PORT for start. The other options override it.
# The token file defaults to run/bridge-token for the player in client/player_name.txt (the default set) and to run/client/NAME/bridge-token for any other.
# --server quick-plays into a multiplayer server, --world into a singleplayer world in instance/saves/.
# start does prepare, then detaches run. run is cage in the foreground, for a service manager that supervises it (prepare first).
# Source ~/lamo/env.sh first. The tools come from one pinned nixpkgs, kept alive by a GC root in ~/lamo/gcroots.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
: "${LAMO:?source ~/lamo/env.sh first: it keeps caches and temp files under ~/lamo}"

# nixos-unstable of 2026-10-20: glibc 2.44, the glibc of the host's /run/opengl-driver Mesa (26.2.5 when pinned). A JDK built against an older
# glibc cannot load that Mesa, so move this pin when the system's glibc moves.
NIXPKGS=github:NixOS/nixpkgs/e513db7b0a65def6f6e17bb55195dfe510871944
GCROOT=$LAMO/gcroots/lamo-client  # tools/ (cage, wlr-randr, xdotool, curl, bun, portablemc, X and GL libraries) and jdk/
MESA_GCROOT=$LAMO/gcroots/lamo-client-mesa  # the pinned Mesa, for --renderer llvmpipe only
FABRIC=fabric:1.21.11:0.19.5
INSTANCE=sodium-min
MOD_JAR=$ROOT/mod/build/libs/lamo-0.1.0.jar
# The client's heap and JIT (docs/STACK.md, "Client"). The same flags are in tools/src/make-launch-cmd.ts; change both together.
CLIENT_JVM=(-Xms64M -Xmx640M -XX:+UseParallelGC -XX:ParallelGCThreads=2 -XX:TieredStopAtLevel=1 -XX:TrimNativeHeapInterval=5000)

die() { echo "$*" >&2; exit 2; }

load_set() {  # after the options are read: the set's file gives what they leave out
  [[ $1 =~ ^[A-Za-z0-9_]{1,16}$ ]] || die "set name must be 1 to 16 letters, digits or _: $1"
  local environment_fps=${MC_CLIENT_FPS:-} MC_CLIENT_FPS=${MC_CLIENT_FPS:-} file=$ROOT/run/sets/$1.env
  [[ $1 == lamo ]] && file=$ROOT/run/site.env
  [[ $1 == lamo || -f $file ]] || die "set $1 has no settings file $file"
  if [[ -f $file ]]; then
    # shellcheck source=/dev/null  # untracked; its keys are in run/set.env.example
    source "$file"
  fi
  NAME=${MC_PLAYER:-$NAME}; PORT=${MC_CLIENT_PORT:-$PORT}; NODE=${MC_CLIENT_NODE:-$NODE}; TOKEN_FILE=${MC_CLIENT_TOKEN_FILE:-$TOKEN_FILE}
  RESOLUTION=${MC_CLIENT_RESOLUTION:-$RESOLUTION}; RENDERER=${MC_CLIENT_RENDERER:-$RENDERER}; FAST_TICKS=${MC_CLIENT_FAST_TICKS:-$FAST_TICKS}
  FPS_LIMIT=${environment_fps:-${MC_CLIENT_FPS:-$FPS_LIMIT}}
  [[ -n $SERVER || -n $WORLD ]] || SERVER=${MC_SERVER_HOST:-127.0.0.1}:${MC_SERVER_PORT:-25565}
}

parse_set() {
  local set_name=${LAMO_SET:-} name="" port="" node="" renderer="" token_file="" resolution="" fps_limit="" fast_ticks=""
  SERVER=""; WORLD=""
  while (($#)); do
    (($# >= 2)) || die "$1 needs a value"
    case $1 in
      --set) set_name=$2 ;;
      --name) name=$2 ;; --port) port=$2 ;; --node) node=$2 ;; --renderer) renderer=$2 ;; --token-file) token_file=$2 ;;
      --server) SERVER=$2 ;; --world) WORLD=$2 ;; --resolution) resolution=$2 ;; --fps-limit) fps_limit=$2 ;; --fast-ticks) fast_ticks=$2 ;;
      *) die "unknown option $1" ;;
    esac
    shift 2
  done
  RESOLUTION=854x480; FPS_LIMIT=${MC_CLIENT_FPS:-}
  NAME=$(tr -d '[:space:]' < "$ROOT/client/player_name.txt"); DEFAULT_NAME=$NAME; PORT=8766; NODE=128; RENDERER=node; TOKEN_FILE=""; FAST_TICKS=false
  [[ -z $set_name ]] || load_set "$set_name"
  NAME=${name:-$NAME}; PORT=${port:-$PORT}; NODE=${node:-$NODE}; RENDERER=${renderer:-$RENDERER}; TOKEN_FILE=${token_file:-$TOKEN_FILE}
  RESOLUTION=${resolution:-$RESOLUTION}
  FPS_LIMIT=${fps_limit:-$FPS_LIMIT}
  FAST_TICKS=${fast_ticks:-$FAST_TICKS}
  [[ $FAST_TICKS == true || $FAST_TICKS == false ]] || die "fast ticks must be true or false: $FAST_TICKS"
  [[ -z $FPS_LIMIT || $FPS_LIMIT =~ ^([1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|250)$ ]] || die "FPS limit must be an integer from 10 to 250: $FPS_LIMIT"
  [[ $RESOLUTION =~ ^[1-9][0-9]*x[1-9][0-9]*$ ]] || die "resolution must be positive WIDTHxHEIGHT: $RESOLUTION"
  [[ $NAME =~ ^[A-Za-z0-9_]{3,16}$ ]] || die "player name must be 3 to 16 letters, digits or _: $NAME"
  [[ $PORT =~ ^[0-9]+$ ]] || die "bridge port must be a number: $PORT"
  ((PORT >= 1024 && PORT <= 65535)) || die "bridge port must be 1024 to 65535: $PORT"
  [[ $NODE =~ ^(12[89]|1[3-9][0-9])$ ]] || die "render node must be a number from 128 to 199: $NODE"
  [[ $RENDERER == node || $RENDERER == llvmpipe ]] || die "renderer must be node or llvmpipe: $RENDERER"
  [[ -z $SERVER || -z $WORLD ]] || die "--server and --world exclude each other"
  [[ -z $SERVER || $SERVER =~ ^[^:[:space:]]+:[0-9]+$ ]] || die "--server must be HOST:PORT: $SERVER"
  SET_DIR=$(realpath -m "$ROOT/run/client/$NAME")
  if [[ $NAME == "$DEFAULT_NAME" ]]; then DEFAULT_TOKEN_FILE=$ROOT/run/bridge-token; else DEFAULT_TOKEN_FILE=$SET_DIR/bridge-token; fi
  if [[ $NAME == "$DEFAULT_NAME" ]]; then GC_LOG=$ROOT/run/logs/client-gc.log; else GC_LOG=$SET_DIR/logs/client-gc.log; fi  # clientGcLog in tools/src/site.ts
  DEFAULT_TOKEN_FILE=$(realpath -m "$DEFAULT_TOKEN_FILE")  # resolved like TOKEN_FILE, so the two compare equal
  TOKEN_FILE=$(realpath -m "${TOKEN_FILE:-$DEFAULT_TOKEN_FILE}")
  PIDFILE=$SET_DIR/run.pid
}

# The set's processes: cage and everything under it have the set's directory as XDG_RUNTIME_DIR, whoever started them and whatever
# run.pid says. A pid file can outlive its set, be overwritten by a second start, and its pid can be reused, so it never decides this.
set_members() {
  grep -lsFxz "XDG_RUNTIME_DIR=$SET_DIR" /proc/[0-9]*/environ | cut -d/ -f3 || true
}

# The pid file holds the pid of the set's cage.
is_running() { [[ -f $PIDFILE ]] && set_members | grep -Fx "$(cat "$PIDFILE")" > /dev/null; }

signal_members() {
  local members
  mapfile -t members < <(set_members)
  ((${#members[@]} == 0)) || kill -s "$1" "${members[@]}" 2>/dev/null || true
}

# A second client of a set would find its bridge port held by the first and run without a bridge.
refuse_second_client() {
  local members
  members=$(set_members)
  [[ -z $members ]] || die "set $NAME already has processes (${members//$'\n'/ }) without a running cage in $PIDFILE; run: $0 stop --name $NAME"
  ! (: < "/dev/tcp/127.0.0.1/$PORT") 2>/dev/null || die "bridge port $PORT is in use; is another client of $NAME running from another checkout?"
}

TOOLS=$GCROOT/tools
JDK=$GCROOT/jdk
MESA=$MESA_GCROOT

build_tools() {
  nix --extra-experimental-features 'nix-command flakes' build --impure --out-link "$GCROOT" --expr "
    let pkgs = (builtins.getFlake \"$NIXPKGS\").legacyPackages.\${builtins.currentSystem}; in
    pkgs.linkFarm \"lamo-client\" [
      { name = \"jdk\"; path = pkgs.jdk21_headless; }
      { name = \"tools\"; path = pkgs.symlinkJoin { name = \"lamo-client-tools\"; paths = with pkgs; [
        cage wlr-randr xdotool curl bun portablemc libglvnd libx11 libxext libxcursor libxrandr libxxf86vm libxi libxrender
        libxfixes libxcb libpulseaudio alsa-lib ]; }; }
    ]"
}

# Mesa from the same nixpkgs as the JDK, so its glibc is theirs, whatever Mesa the host has (none on a host without a GPU).
build_mesa() {
  nix --extra-experimental-features 'nix-command flakes' build --out-link "$MESA_GCROOT" "$NIXPKGS#mesa.out"
}

# A detached process goes into a scope of the user's systemd manager when the host has one, so it does not belong to the
# cgroup of whatever started this script and does not stop when that service stops or is killed for memory.
user_scope() {
  local fd manager keep=(-u XDG_RUNTIME_DIR)
  manager=/run/user/$(id -u)
  # Do not redirect this loop: closing Bash's saved stderr fd would leave stderr redirected.
  for fd in "/proc/$BASHPID/fd/"*; do
    fd=${fd##*/}
    [[ -e /proc/$BASHPID/fd/$fd ]] && ((fd > 2)) && eval "exec $fd>&-"  # a caller's lock fd must not live on in the game
  done
  [[ -n ${XDG_RUNTIME_DIR+x} ]] && keep=("XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR")
  if command -v systemd-run >/dev/null 2>&1 && [[ -S $manager/systemd/private ]]; then
    XDG_RUNTIME_DIR=$manager exec systemd-run --user --scope --quiet --collect -- env "${keep[@]}" "$@"
  fi
  exec "$@"
}

# What a start needs in place: the render node, the mod jar, the tools, the token and the instance.
prepare() {
  mkdir -p "$SET_DIR"; chmod 700 "$SET_DIR"
  [[ $RENDERER == llvmpipe || -c /dev/dri/renderD$NODE ]] || die "no render node /dev/dri/renderD$NODE"
  [[ -f $MOD_JAR ]] || die "no $MOD_JAR; build it with: $0 build-mod"
  build_tools
  [[ $RENDERER == node ]] || build_mesa
  install_game
  if [[ ! -f $TOKEN_FILE ]]; then
    [[ $TOKEN_FILE == "$DEFAULT_TOKEN_FILE" ]] || die "no token file $TOKEN_FILE"
    (umask 077; head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=' > "$TOKEN_FILE")
  fi
  local fps_args=()
  [[ -z $FPS_LIMIT ]] || fps_args=(--fps-limit "$FPS_LIMIT")
  "$TOOLS/bin/bun" "$ROOT/tools/src/setup-instances.ts" --instance "$INSTANCE" --dest "$SET_DIR/instance" --port "$PORT" --token-file "$TOKEN_FILE" "${fps_args[@]}"
}

# Installs and checks the game in client/main, which every set shares, one set at a time: a check rewrites a version or asset file
# when Mojang's manifest changed it, and another set reading it then fails. The game's own start passes --fetch-exclude-all, so it
# neither fetches the manifest nor checks or rewrites the version files against it.
install_game() {
  mkdir -p "$ROOT/client/main"
  flock "$ROOT/client/main" "$TOOLS/bin/portablemc" --main-dir "$ROOT/client/main" start --dry "$FABRIC"
}

case "${1:-}" in
  setup)
    shift; (($# == 0)) || die "setup takes no options"
    build_tools; install_game
    ;;
  build-mod)
    shift; (($# == 0)) || die "build-mod takes no options"
    build_tools
    (cd "$ROOT/mod" && JAVA_HOME=$JDK ./gradlew --no-daemon --project-cache-dir "$LAMO/cache/lamo-gradle" remapJar)
    ;;
  start)
    shift; parse_set "$@"
    [[ -n $SERVER || -n $WORLD ]] || die "start needs --server HOST:PORT or --world NAME"
    mkdir -p "$SET_DIR"; chmod 700 "$SET_DIR"
    exec 9> "$SET_DIR/start.lock"
    flock -n 9 || die "another start of $NAME is running"
    is_running && { echo "already running ($(cat "$PIDFILE"))"; exit 0; }
    refuse_second_client
    prepare "$@"
    user_scope setsid "$HERE/run.sh" run "$@" 9>&- &
    pid=$!
    until ! kill -0 "$pid" 2>/dev/null || [[ $(ps -o pgid= -p "$pid" | tr -d ' ') == "$pid" ]]; do sleep 0.05; done
    sleep 1
    is_running || { rm -f "$PIDFILE"; echo "cage exited at start; see $SET_DIR/cage.log" >&2; exit 1; }
    if [[ $RENDERER == node ]]; then on=renderD$NODE; else on=llvmpipe; fi
    echo "started $NAME pid $pid on $on, bridge 127.0.0.1:$PORT"
    ;;
  prepare)
    shift; parse_set "$@"
    prepare "$@"
    ;;
  run)
    shift; parse_set "$@"
    [[ -n $SERVER || -n $WORLD ]] || die "run needs --server HOST:PORT or --world NAME"
    refuse_second_client
    if [[ -n $WORLD ]]; then join=(--join-world "$WORLD"); else join=(--join-server "${SERVER%:*}" --join-server-port "${SERVER##*:}"); fi
    export XDG_RUNTIME_DIR=$SET_DIR WLR_BACKENDS=headless WLR_RENDERER=gles2 WLR_LIBINPUT_NO_DEVICES=1 WLR_HEADLESS_OUTPUTS=1
    if [[ $RENDERER == node ]]; then
      export WLR_RENDER_DRM_DEVICE=/dev/dri/renderD$NODE
    else  # XWayland's GLX draws with the pinned Mesa's software driver too
      export WLR_RENDERER=pixman XWAYLAND_NO_GLAMOR=1 LIBGL_DRIVERS_PATH=$MESA/lib/dri LAMO_CLIENT_MESA=$MESA
    fi
    export LAMO_TOOLS=$TOOLS LAMO_CLIENT_RESOLUTION=$RESOLUTION
    mkdir -p "$(dirname "$GC_LOG")"
    # In the environment, not --jvm-arg: portablemc splits that at commas.
    export JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:+$JAVA_TOOL_OPTIONS }-Xlog:gc*:file=$GC_LOG:time,uptime,level,tags:filecount=3,filesize=10m"
    [[ $FAST_TICKS == false ]] || JAVA_TOOL_OPTIONS+=" -Dlamo.experimental.fastTicks=true"
    echo "$$" > "$PIDFILE"
    exec "$TOOLS/bin/cage" -d -- "$HERE/in_cage.sh" "$SET_DIR/client.log" \
      "$TOOLS/bin/portablemc" --main-dir "$ROOT/client/main" start --fetch-exclude-all --mc-dir "$SET_DIR/instance" --jvm "$JDK/bin/java" \
      --jvm-arg="$(IFS=,; echo "${CLIENT_JVM[*]}")" -u "$NAME" --resolution "$RESOLUTION" "${join[@]}" "$FABRIC" \
      > "$SET_DIR/cage.log" 2>&1 < /dev/null
    ;;
  stop)
    shift; parse_set "$@"
    [[ -n $(set_members) ]] || { echo "not running"; rm -f "$PIDFILE"; exit 0; }
    signal_members TERM
    for _ in $(seq 20); do [[ -n $(set_members) ]] || break; sleep 1; done
    signal_members KILL
    rm -f "$PIDFILE"; echo stopped
    ;;
  status)
    shift; parse_set "$@"
    if is_running; then echo "running pid $(cat "$PIDFILE")"
    elif [[ -n $(set_members) ]]; then echo "cage of $PIDFILE gone, but the set still has processes; run stop"; exit 1
    else echo "stopped"; exit 1; fi
    ;;
  health)
    shift; parse_set "$@"
    [[ -x $GCROOT/tools/bin/curl ]] || die "no tools in $GCROOT; run: $0 setup"
    # A client whose tick is stale answers 503 with its tick_age_ms; --fail-with-body keeps that body and still exits 22.
    "$GCROOT/tools/bin/curl" -sS --fail-with-body -m 5 -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$TOKEN_FILE")") "http://127.0.0.1:$PORT/health"
    ;;
  *) echo "usage: $0 setup | build-mod | start | prepare | run | stop | status | health [--set SET] [--name NAME] [--port PORT] [--node N] [--renderer node|llvmpipe] [--token-file FILE] [--server HOST:PORT | --world NAME]" >&2; exit 2 ;;
esac
