#!/usr/bin/env bash
# Usage: run.sh setup | start [paper|lithium|vanilla] [--fresh] | run [paper|lithium|vanilla] | stop | status
# "setup" fetches the pinned Paper jar and writes the config (server.properties, whitelist, plugin configs) from
# the tracked files and run/site.env; "start" and "run" do the same first. "run" stays in the foreground (for
# systemd in the VM, or launchd); "start" detaches.
# paper (default) runs the pinned Paper jar. lithium and vanilla run Fabric; the variant
# picks which jars in mods-<variant>/ are symlinked into mods/.
# SERVER_DIR (default: this script's directory) is where the world, logs and generated files go, so a server
# can be built somewhere else from the same checkout. The tracked inputs always come from this script's directory.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "${SERVER_DIR:-$HERE}"
SERVER_DIR=$(cd "${SERVER_DIR:-$HERE}" && pwd)
cd "$SERVER_DIR"
# A detached process goes into a scope of the user's systemd manager when the host has one, so it does not belong to the
# cgroup of whatever started this script and does not stop when that service stops or is killed for memory.
user_scope() {
  local fd manager=/run/user/$(id -u) keep=(-u XDG_RUNTIME_DIR)
  # Do not redirect this loop: closing Bash's saved stderr fd would leave stderr redirected.
  for fd in /proc/$BASHPID/fd/*; do
    fd=${fd##*/}
    [[ -e /proc/$BASHPID/fd/$fd ]] && ((fd > 2)) && eval "exec $fd>&-"  # a caller's lock fd must not live on in the game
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
    default_python() { echo python3; }
    sha256() { shasum -a 256 "$1" | cut -d' ' -f1; } ;;
  Linux)  # with Nix (server-box): the pinned nixpkgs builds; without (the VM): apt's openjdk-21-jre-headless and python3 on PATH
    default_java() { if command -v nix >/dev/null; then pinned_nix_tool jdk21_headless java; else echo java; fi; }
    default_python() { if command -v nix >/dev/null; then pinned_nix_tool python3 python3; else echo python3; fi; }
    sha256() { sha256sum "$1" | cut -d' ' -f1; } ;;
  *) echo "unsupported OS $(uname -s)" >&2; exit 2 ;;
esac
# nixos-unstable of 2026-09-13: OpenJDK 21.0.12.1, Python 3.14.7. A fixed revision, so every host runs the same builds.
NIXPKGS=github:NixOS/nixpkgs/02f5696b0e6097e589076d886b317b83ff0437d7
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
mkdir -p logs mods

# Aikar's flags (https://docs.papermc.io/paper/aikars-flags). Owner chose -Xms256M instead of Xms=Xmx.
AIKAR_FLAGS=(
  -Xms256M -Xmx3G -XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200
  -XX:+UnlockExperimentalVMOptions -XX:+DisableExplicitGC -XX:+AlwaysPreTouch
  -XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40 -XX:G1HeapRegionSize=8M
  -XX:G1ReservePercent=20 -XX:G1HeapWastePercent=5 -XX:G1MixedGCCountTarget=4
  -XX:InitiatingHeapOccupancyPercent=15 -XX:G1MixedGCLiveThresholdPercent=90
  -XX:G1RSetUpdatingPauseTimePercent=5 -XX:SurvivorRatio=32 -XX:+PerfDisableSharedMem
  -XX:MaxTenuringThreshold=1 -Dusing.aikars.flags=https://mcflags.emc.gs -Daikars.new.flags=true
)
FABRIC_FLAGS=(-Xms1G -Xmx3G)
# The server's stdin is /dev/null. With JLine on, the console then reads end-of-file again and again and prints its "> " prompt
# each time (about 40 KB/s into the console log). Without JLine it reads System.in line by line and stops at end-of-file.
CONSOLE_FLAGS=(-Dterminal.jline=false)

paper_sha_ok() { [[ -f $PAPER_JAR && $(sha256 "$PAPER_JAR") == "$PAPER_SHA256" ]]; }

fetch_paper() {
  paper_sha_ok && return 0
  curl -fsSL -A "clef-minecraft/1.0 (local dev server)" -o "$PAPER_JAR" "$PAPER_URL"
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

render_config() { local python; python=$(default_python); "$python" "$HERE/setup_server.py" "$SERVER_DIR"; }

is_running() { [[ -f $PIDFILE ]] && kill -0 "$(cat $PIDFILE)" 2>/dev/null; }

case "${1:-}" in
  setup) fetch_paper; fetch_coreprotect; fetch_bluemap; render_config ;;
  start|run)
    variant=${2:-paper}
    case $variant in
      paper) fetch_paper; fetch_coreprotect; fetch_bluemap; launch_jar=$PAPER_JAR; jvm_flags=("${AIKAR_FLAGS[@]}") ;;
      lithium|vanilla) [[ -d mods-$variant ]] || { echo "no mods-$variant" >&2; exit 2; }; launch_jar=fabric-server-launch.jar; jvm_flags=("${FABRIC_FLAGS[@]}") ;;
      *) echo "unknown variant $variant" >&2; exit 2 ;;
    esac
    is_running && { echo "already running ($(cat $PIDFILE))"; exit 1; }
    if [[ ${3:-} == --fresh || ! -f world/level.dat ]]; then archive_coreprotect; fi
    [[ ${3:-} == --fresh ]] && rm -rf world world_nether world_the_end
    if [[ -n ${JAVA_HOME:-} ]]; then JAVA=$JAVA_HOME/bin/java; else JAVA=$(default_java); fi
    render_config
    find mods -mindepth 1 -maxdepth 1 -delete
    for jar in mods-$variant/*.jar; do [[ -e $jar ]] && ln -s "../$jar" "mods/$(basename "$jar")"; done
    echo "$variant" > .variant
    if [[ $1 == run ]]; then
      echo $$ > $PIDFILE  # exec keeps this pid
      exec "$JAVA" -Djava.awt.headless=true "${CONSOLE_FLAGS[@]}" "${jvm_flags[@]}" -jar "$launch_jar" nogui < /dev/null
    fi
    user_scope perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' "$JAVA" -Djava.awt.headless=true "${CONSOLE_FLAGS[@]}" "${jvm_flags[@]}" -jar "$launch_jar" nogui \
      > "logs/console-$variant.log" 2>&1 < /dev/null &
    pid=$!
    echo $pid > $PIDFILE
    # Until perl has called setsid the server is in the caller's process group, and a caller that kills its group when it
    # ends (a shell harness, after its last command) kills it there. So wait for the new group.
    until ! kill -0 $pid 2>/dev/null || [[ $(ps -o pgid= -p $pid | tr -d ' ') == "$pid" ]]; do sleep 0.05; done
    sleep 1  # a JVM that cannot launch (bad flag, no JDK) is gone by now
    is_running || { rm -f $PIDFILE; echo "$variant server exited at start; see $SERVER_DIR/logs/console-$variant.log" >&2; exit 1; }
    echo "started $variant pid $pid"
    ;;
  stop)
    is_running || { echo "not running"; rm -f $PIDFILE; exit 0; }
    pid=$(cat $PIDFILE)
    kill "$pid"  # SIGTERM: Paper saves the worlds and stops
    for _ in $(seq 60); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -0 "$pid" 2>/dev/null && kill -9 "$pid"
    rm -f $PIDFILE; echo stopped
    ;;
  status)
    if is_running; then echo "running pid $(cat $PIDFILE) variant $(cat .variant 2>/dev/null)"; else echo "stopped"; exit 1; fi
    ;;
  *) echo "usage: $0 setup | start|run [paper|lithium|vanilla] [--fresh] | stop | status" >&2; exit 2;;
esac
