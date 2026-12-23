#!/usr/bin/env bash
# Usage: run.sh setup | start [--fresh] | run | stop | status | java-home | bun-path
# setup fetches the pinned Paper jar and writes config from tracked files and run/site.env.
# start does the same first, then detaches. run is the server in the foreground, for a service manager that supervises it (setup first).
# java-home and bun-path print the JDK and the Bun that start and run use, for tools that need the same ones.
# SERVER_DIR (default: this script's directory) is where the world, logs and generated files go, so a server
# can be built somewhere else from the same checkout. The tracked inputs always come from this script's directory.
# MC_SERVER_RUNTIME=apple-container (a Mac; tools/mc.sh passes it and MC_SERVER_HOST from the set) runs the JVM in a Linux container of
# Apple's `container` CLI instead, on SERVER_IMAGE, with SERVER_DIR mounted at the same path and Paper's ports published on MC_SERVER_HOST.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "${SERVER_DIR:-$HERE}"
SERVER_DIR=$(cd "${SERVER_DIR:-$HERE}" && pwd)
cd "$SERVER_DIR"
# A detached process goes into a scope of the user's systemd manager when the host has one, so it does not belong to the
# cgroup of whatever started this script and does not stop when that service stops or is killed for memory.
user_scope() {
  local fd manager keep=(-u XDG_RUNTIME_DIR)
  manager=/run/user/$(id -u)
  # Do not redirect this loop: closing Bash's saved stderr fd would leave stderr redirected. /dev/fd, not /proc/$BASHPID/fd: a Mac has
  # no /proc, and its Bash 3.2 no BASHPID.
  for fd in /dev/fd/*; do
    fd=${fd##*/}
    [[ -e /dev/fd/$fd ]] && ((fd > 2)) && eval "exec $fd>&-"  # a caller's lock fd must not live on in the game
  done
  [[ -n ${XDG_RUNTIME_DIR+x} ]] && keep=("XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR")
  if command -v systemd-run >/dev/null 2>&1 && [[ -S $manager/systemd/private ]]; then
    XDG_RUNTIME_DIR=$manager exec systemd-run --user --scope --quiet --collect -- env "${keep[@]}" "$@"
  fi
  exec "$@"
}
case $(uname -s) in
  Darwin)  # -F: fail when there is no JDK 21, instead of printing the default JDK
    default_java() { local home; home=$(/usr/libexec/java_home -F -v 21) && echo "$home/bin/java"; }
    default_bun() { echo bun; }
    sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
    cwd_of() { lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'; } ;;
  Linux)  # Use pinned Nix builds when available, otherwise tools on PATH.
    default_java() { if command -v nix >/dev/null; then pinned_nix_tool jdk21_headless java; else echo java; fi; }
    default_bun() { if command -v nix >/dev/null; then pinned_nix_tool bun bun; else echo bun; fi; }
    sha256() { sha256sum "$1" | cut -d' ' -f1; }
    cwd_of() { readlink "/proc/$1/cwd"; } ;;
  *) echo "unsupported OS $(uname -s)" >&2; exit 2 ;;
esac
# nixos-unstable of 2026-10-20: OpenJDK 21.0.12.1, Bun 1.4.2. A fixed revision, so every host runs the same builds; the pin of flake.nix and client/linux/run.sh.
NIXPKGS=github:NixOS/nixpkgs/e513db7b0a65def6f6e17bb55195dfe510871944
# attribute, program: the program's path in the pinned build. The out-link in .nix/ is the GC root that keeps the build.
pinned_nix_tool() { nix --extra-experimental-features 'nix-command flakes' build --out-link ".nix/$1" "$NIXPKGS#$1" && echo "$SERVER_DIR/.nix/$1/bin/$2"; }
PIDFILE=run.pid
PAPER_BUILD=132
PAPER_JAR=paper-1.21.11-$PAPER_BUILD.jar
PAPER_SHA256=5ffef465eeeb5f2a3c23a24419d97c51afd7dbb4923ff42df9a3f58bba1ccfba
PAPER_URL=https://fill-data.papermc.io/v1/objects/$PAPER_SHA256/$PAPER_JAR
COREPROTECT_JAR=CoreProtect-CE-24.1.jar
COREPROTECT_SHA256=a2acef7c06ef201355cef07d591a6055dfed358ad768faaaaaf4e276865ecc97
COREPROTECT_URL=https://cdn.modrinth.com/data/Lu3KuzdV/versions/3sehX6Sg/CoreProtect-CE-24.1.jar
BLUEMAP_JAR=bluemap-5.16-paper.jar
BLUEMAP_SHA256=79dbaeb260532dbd56624f8bce8ab22fbca158ae4a2860b04fcceffb9e4676ca
BLUEMAP_URL=https://cdn.modrinth.com/data/swbUV1cr/versions/Vb2ZE8bR/bluemap-5.16-paper.jar
# The image of MC_SERVER_RUNTIME=apple-container, linux/arm64 on Apple silicon: Eclipse Temurin 21.0.9+10 JRE on Ubuntu 24.04, by its index digest.
SERVER_IMAGE=docker.io/library/eclipse-temurin:21.0.9_10-jre@sha256:d45e4719da1774b3abde398867f78a6d9b9afe4265f574f3d54062f6daeb00b3
# The container's CPUs and memory: room for the 1536 MiB heap below, the JVM's own memory and the container's kernel.
CONTAINER_CPUS=4
CONTAINER_MEMORY=3G
mkdir -p logs

# Aikar's flags (https://docs.papermc.io/paper/aikars-flags). The user chose -Xms256M instead of Xms=Xmx, and -Xmx1536M (ADR-0003).
AIKAR_FLAGS=(
  -Xms256M -Xmx1536M -XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200
  -XX:+UnlockExperimentalVMOptions -XX:+DisableExplicitGC -XX:+AlwaysPreTouch
  -XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40 -XX:G1HeapRegionSize=8M
  -XX:G1ReservePercent=20 -XX:G1HeapWastePercent=5 -XX:G1MixedGCCountTarget=4
  -XX:InitiatingHeapOccupancyPercent=15 -XX:G1MixedGCLiveThresholdPercent=90
  -XX:G1RSetUpdatingPauseTimePercent=5 -XX:SurvivorRatio=32 -XX:+PerfDisableSharedMem
  -XX:MaxTenuringThreshold=1 -Dusing.aikars.flags=https://mcflags.emc.gs -Daikars.new.flags=true
)
# The server's stdin is /dev/null. With JLine on, the console then reads end-of-file again and again and prints its "> " prompt
# each time (about 40 KB/s into the console log). Without JLine it reads System.in line by line and stops at end-of-file.
CONSOLE_FLAGS=(-Dterminal.jline=false)

paper_sha_ok() { [[ -f $PAPER_JAR && $(sha256 "$PAPER_JAR") == "$PAPER_SHA256" ]]; }

fetch_paper() {
  paper_sha_ok && return 0
  curl -fsSL -A "mc-agent-tampering/1.0 (local dev server)" -o "$PAPER_JAR" "$PAPER_URL"
  paper_sha_ok || { rm -f "$PAPER_JAR"; echo "paper sha256 mismatch" >&2; exit 3; }
}

fetch_coreprotect() {
  mkdir -p plugins
  local jar=plugins/$COREPROTECT_JAR
  [[ -f $jar && $(sha256 "$jar") == "$COREPROTECT_SHA256" ]] && return 0
  curl -fsSL -o "$jar.new" "$COREPROTECT_URL"
  [[ $(sha256 "$jar.new") == "$COREPROTECT_SHA256" ]] || { rm -f "$jar.new"; echo "CoreProtect sha256 mismatch" >&2; exit 3; }
  mv "$jar.new" "$jar"
}

archive_coreprotect() {
  local files=() file archive
  for file in plugins/CoreProtect/database.db*; do [[ -f $file ]] && files+=("$file"); done
  [[ ${#files[@]} -gt 0 ]] || return 0
  mkdir -p plugins/CoreProtect/archive
  archive=$(mktemp -d "plugins/CoreProtect/archive/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
  mv "${files[@]}" "$archive/"
  echo "CoreProtect archived to $archive"
}

fetch_bluemap() {
  local jar=plugins/$BLUEMAP_JAR
  [[ -f $jar && $(sha256 "$jar") == "$BLUEMAP_SHA256" ]] && return 0
  mkdir -p plugins
  curl -fsSL -o "$jar.new" "$BLUEMAP_URL"
  if [[ $(sha256 "$jar.new") != "$BLUEMAP_SHA256" ]]; then
    rm -f "$jar.new"
    echo "bluemap sha256 mismatch" >&2; exit 3
  fi
  mv "$jar.new" "$jar"
}

# A checkout runs tools/src/setup-server.ts; a server host has the bundle tools/mc.sh sync-server copies in its place.
render_config() {
  local bun setup=$HERE/../tools/src/setup-server.ts
  [[ -f $setup ]] || setup=${setup%.ts}.js
  bun=$(default_bun)
  "$bun" "$setup" "$SERVER_DIR"
}

# The server runs in this directory. A pid file whose process runs elsewhere is stale: the system has given its pid to another process.
# If cwd cannot be read (e.g. missing lsof on macOS), fall back to kill -0 so stop never drops a live server.
is_running() {
  local pid cwd
  [[ -f $PIDFILE ]] && pid=$(<"$PIDFILE") && kill -0 "$pid" 2>/dev/null || return 1
  cwd=$(cwd_of "$pid" 2>/dev/null || true)
  [[ -z $cwd || $cwd == "$(pwd -P)" ]]
}

# A new map (--fresh, or no world yet) starts CoreProtect's database over; the old one is archived.
reset_map_data() {
  if [[ ${1:-} == --fresh || ! -f world/level.dat ]]; then archive_coreprotect; fi
  [[ ${1:-} == --fresh ]] && rm -rf world world_nether world_the_end
  return 0
}

java_path() { if [[ -n ${JAVA_HOME:-} ]]; then echo "$JAVA_HOME/bin/java"; else default_java; fi; }
java_home() { local java; java=$(java_path) && dirname "$(dirname "$java")"; }

# The container of this server directory, so servers of other directories keep their own.
container_name() { echo "lamo-server-$(printf %s "$SERVER_DIR" | shasum -a 256 | cut -c1-16)"; }

# A key of the server.properties setup wrote.
property() { sed -n "s/^$1=//p" server.properties; }

# In a container the server runs as this user, the owner of SERVER_DIR's files as the mount shows them, and the `container run` CLI stays
# attached: its pid is the server's, its output the console's, and it passes SIGTERM on to the JVM. Paper listens on the container's
# interfaces (setup-server); the CLI publishes its game, RCON and BlueMap ports on MC_SERVER_HOST.
server_command() {
  local java=java port
  case ${MC_SERVER_RUNTIME:-} in
    '') java=$(java_path); SERVER_COMMAND=() ;;
    apple-container)
      [[ $(uname -s) == Darwin ]] || { echo "MC_SERVER_RUNTIME=apple-container needs a Mac" >&2; exit 2; }
      SERVER_COMMAND=(container run --rm --name "$(container_name)" --cpus "$CONTAINER_CPUS" --memory "$CONTAINER_MEMORY" --user "$(id -u):$(id -g)"
        --mount "type=bind,source=$SERVER_DIR,target=$SERVER_DIR" --workdir "$SERVER_DIR")
      for port in "$(property server-port)" "$(property rcon.port)" "$(sed -n 's/^port: *//p' plugins/BlueMap/webserver.conf)"; do
        SERVER_COMMAND+=(--publish "${MC_SERVER_HOST:?MC_SERVER_HOST is where the Mac publishes the server}:$port:$port")
      done
      SERVER_COMMAND+=("$SERVER_IMAGE") ;;
    *) echo "MC_SERVER_RUNTIME must be apple-container or unset, not $MC_SERVER_RUNTIME" >&2; exit 2 ;;
  esac
  SERVER_COMMAND+=("$java" -Djava.awt.headless=true "${CONSOLE_FLAGS[@]}" "${AIKAR_FLAGS[@]}" -jar "$PAPER_JAR" nogui)
}

case "${1:-}" in
  setup) fetch_paper; fetch_coreprotect; fetch_bluemap; render_config ;;
  start)
    [[ $# == 1 || ( $# == 2 && $2 == --fresh ) ]] || { echo "usage: $0 start [--fresh]" >&2; exit 2; }
    # One start at a time, so a second start --fresh cannot wipe the worlds of a server the first just started. Perl's flock, as macOS has no flock(1);
    # the lock is on fd 9's open file, which the game's launch line closes, so the lock ends with this script.
    exec 9> start.lock
    perl -MFcntl=:flock -e 'open(my $lock, ">&=", 9) or exit 1; flock($lock, LOCK_EX | LOCK_NB) or exit 1' || { echo "another start of $SERVER_DIR is running" >&2; exit 1; }
    fetch_paper; fetch_coreprotect; fetch_bluemap
    is_running && { echo "already running ($(cat $PIDFILE))"; exit 1; }
    reset_map_data "${2:-}"
    render_config
    server_command
    user_scope perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' "${SERVER_COMMAND[@]}" \
      > "logs/console-paper.log" 2>&1 < /dev/null 9>&- &
    pid=$!
    echo $pid > $PIDFILE
    # Until perl has called setsid the server is in the caller's process group, and a caller that kills its group when it
    # ends (a shell harness, after its last command) kills it there. So wait for the new group.
    until ! kill -0 $pid 2>/dev/null || [[ $(ps -o pgid= -p $pid | tr -d ' ') == "$pid" ]]; do sleep 0.05; done
    sleep 1  # a JVM that cannot launch (bad flag, no JDK) is gone by now
    is_running || { rm -f $PIDFILE; echo "paper server exited at start; see $SERVER_DIR/logs/console-paper.log" >&2; exit 1; }
    echo "started paper pid $pid"
    ;;
  run)
    [[ $# == 1 ]] || { echo "usage: $0 run" >&2; exit 2; }
    reset_map_data ""
    server_command
    echo $$ > $PIDFILE
    exec "${SERVER_COMMAND[@]}" > "logs/console-paper.log" 2>&1 < /dev/null
    ;;
  java-home) java_home ;;
  bun-path) default_bun ;;
  stop)
    is_running || { echo "not running"; rm -f $PIDFILE; exit 0; }
    pid=$(cat $PIDFILE)
    kill "$pid"  # SIGTERM: Paper saves the worlds and stops
    for _ in $(seq 60); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    if kill -0 "$pid" 2>/dev/null; then
      [[ ${MC_SERVER_RUNTIME:-} == apple-container ]] && { container kill "$(container_name)" || true; }  # the CLI's death would leave its container running
      kill -9 "$pid" 2>/dev/null || true
    fi
    rm -f $PIDFILE; echo stopped
    ;;
  status)
    if is_running; then echo "running pid $(cat $PIDFILE)"; else echo "stopped"; exit 1; fi
    ;;
  *) echo "usage: $0 setup | start [--fresh] | run | stop | status | java-home | bun-path" >&2; exit 2;;
esac
