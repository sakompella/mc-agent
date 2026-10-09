#!/usr/bin/env bash
# Usage: run.sh start [paper|lithium|vanilla] [--fresh] | run [paper|lithium|vanilla] | stop | status
# "run" stays in the foreground (for systemd in the VM, or launchd); "start" detaches.
# paper (default) runs the pinned Paper jar. lithium and vanilla run Fabric; the variant
# picks which jars in mods-<variant>/ are symlinked into mods/.
set -euo pipefail
cd "$(dirname "$0")"
MAC_JAVA_HOME=$HOME/Library/Java/JavaVirtualMachines/temurin-21.0.9/Contents/Home
if [[ -n ${JAVA_HOME:-} ]]; then JAVA=$JAVA_HOME/bin/java
elif [[ -x $MAC_JAVA_HOME/bin/java ]]; then JAVA=$MAC_JAVA_HOME/bin/java
else JAVA=java  # the Linux VM: apt openjdk-21-jre-headless
fi
PIDFILE=run.pid
PAPER_BUILD=132
PAPER_JAR=paper-1.21.11-$PAPER_BUILD.jar
PAPER_SHA256=5ffef465eeeb5f2a3c23a24419d97c51afd7dbb4923ff42df9a3f58bba1ccfba
PAPER_URL=https://fill-data.papermc.io/v1/objects/$PAPER_SHA256/$PAPER_JAR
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

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
paper_sha_ok() { [[ -f $PAPER_JAR && $(sha256 "$PAPER_JAR") == "$PAPER_SHA256" ]]; }

fetch_paper() {
  paper_sha_ok && return 0
  curl -fsSL -A "clef-minecraft/1.0 (local dev server)" -o "$PAPER_JAR" "$PAPER_URL"
  paper_sha_ok || { rm -f "$PAPER_JAR"; echo "paper sha256 mismatch" >&2; exit 3; }
}

is_running() { [[ -f $PIDFILE ]] && kill -0 "$(cat $PIDFILE)" 2>/dev/null; }

case "${1:-}" in
  start|run)
    variant=${2:-paper}
    case $variant in
      paper) fetch_paper; launch_jar=$PAPER_JAR; jvm_flags=("${AIKAR_FLAGS[@]}") ;;
      lithium|vanilla) [[ -d mods-$variant ]] || { echo "no mods-$variant" >&2; exit 2; }; launch_jar=fabric-server-launch.jar; jvm_flags=("${FABRIC_FLAGS[@]}") ;;
      *) echo "unknown variant $variant" >&2; exit 2 ;;
    esac
    is_running && { echo "already running ($(cat $PIDFILE))"; exit 1; }
    [[ ${3:-} == --fresh ]] && rm -rf world world_nether world_the_end
    find mods -mindepth 1 -maxdepth 1 -delete
    for jar in mods-$variant/*.jar; do [[ -e $jar ]] && ln -s "../$jar" "mods/$(basename "$jar")"; done
    echo "$variant" > .variant
    if [[ $1 == run ]]; then
      echo $$ > $PIDFILE  # exec keeps this pid
      exec "$JAVA" -Djava.awt.headless=true "${jvm_flags[@]}" -jar "$launch_jar" nogui < /dev/null
    fi
    perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' "$JAVA" -Djava.awt.headless=true "${jvm_flags[@]}" -jar "$launch_jar" nogui \
      > "logs/console-$variant.log" 2>&1 < /dev/null &
    echo $! > $PIDFILE
    echo "started $variant pid $(cat $PIDFILE)"
    ;;
  stop)
    is_running || { echo "not running"; rm -f $PIDFILE; exit 0; }
    pid=$(cat $PIDFILE)
    python3 ../bench/rcon.py stop >/dev/null 2>&1 || kill "$pid"
    for _ in $(seq 60); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -0 "$pid" 2>/dev/null && kill -9 "$pid"
    rm -f $PIDFILE; echo stopped
    ;;
  status)
    if is_running; then echo "running pid $(cat $PIDFILE) variant $(cat .variant 2>/dev/null)"; else echo "stopped"; exit 1; fi
    ;;
  *) echo "usage: $0 start|run [paper|lithium|vanilla] [--fresh] | stop | status" >&2; exit 2;;
esac
