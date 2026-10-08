#!/usr/bin/env bash
# Usage: run.sh start [lithium|vanilla] [--fresh] | run [lithium|vanilla] | stop | status
# "run" stays in the foreground (for launchd); "start" detaches.
# Variant picks which jars in mods-<variant>/ are symlinked into mods/.
set -euo pipefail
cd "$(dirname "$0")"
JAVA="${JAVA_HOME:-$HOME/Library/Java/JavaVirtualMachines/temurin-21.0.9/Contents/Home}/bin/java"
PIDFILE=run.pid
mkdir -p logs

is_running() { [[ -f $PIDFILE ]] && kill -0 "$(cat $PIDFILE)" 2>/dev/null; }

case "${1:-}" in
  start|run)
    variant=${2:-lithium}
    [[ -d mods-$variant ]] || { echo "no mods-$variant" >&2; exit 2; }
    is_running && { echo "already running ($(cat $PIDFILE))"; exit 1; }
    [[ ${3:-} == --fresh ]] && rm -rf world
    find mods -mindepth 1 -maxdepth 1 -delete
    for jar in mods-$variant/*.jar; do [[ -e $jar ]] && ln -s "../$jar" "mods/$(basename "$jar")"; done
    echo "$variant" > .variant
    if [[ $1 == run ]]; then
      echo $$ > $PIDFILE  # exec keeps this pid
      exec "$JAVA" -Djava.awt.headless=true -Xms1G -Xmx3G -jar fabric-server-launch.jar nogui < /dev/null
    fi
    perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' "$JAVA" -Djava.awt.headless=true -Xms1G -Xmx3G -jar fabric-server-launch.jar nogui \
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
  *) echo "usage: $0 start|run [lithium|vanilla] [--fresh] | stop | status" >&2; exit 2;;
esac
