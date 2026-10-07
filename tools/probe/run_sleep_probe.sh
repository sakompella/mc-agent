#!/bin/sh
# No GUI initialization. Both probes finish in about six seconds.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
JAVA_HOME="${JAVA_HOME:-/Users/USER/Library/Java/JavaVirtualMachines/temurin-21.0.9/Contents/Home}"
LIB="$HERE/build/lib"
CP="$HERE/build/classes:$LIB/lwjgl-3.3.3.jar:$LIB/lwjgl-3.3.3-natives-macos-arm64.jar"
MODE="${1:-sleep}"
case "$MODE" in
  sleep) CLASS=SleepProbe ;;
  timer) CLASS=TimerProbe ;;
  production)
    "$JAVA_HOME/bin/javac" -J-Djava.awt.headless=true --release 21 -cp "$LIB/lwjgl-3.3.3.jar" -d "$HERE/build/classes" \
      "$HERE/src/MacFrameTimerProbe.java" "$HERE/../../bridge/src/main/java/dev/clef/bridge/MacFrameTimer.java"
    exec "$JAVA_HOME/bin/java" -Djava.awt.headless=true -cp "$CP" dev.clef.bridge.MacFrameTimerProbe
    ;;
  *) echo "usage: run_sleep_probe.sh sleep|timer|production" >&2; exit 2 ;;
esac
"$JAVA_HOME/bin/javac" -J-Djava.awt.headless=true --release 21 -cp "$LIB/lwjgl-3.3.3.jar" -d "$HERE/build/classes" "$HERE/src/$CLASS.java"
exec "$JAVA_HOME/bin/java" -Djava.awt.headless=true -cp "$CP" "$CLASS"
