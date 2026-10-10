#!/bin/sh
# No GUI initialization. Both probes finish in about six seconds.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
JAVA_HOME="${JAVA_HOME:-$HOME/Library/Java/JavaVirtualMachines/temurin-21.0.9/Contents/Home}"
LIB="$HERE/build/lib"
CP="$HERE/build/classes:$LIB/lwjgl-3.3.3.jar:$LIB/lwjgl-3.3.3-natives-macos-arm64.jar"
MODE="${1:-sleep}"
case "$MODE" in
  sleep) CLASS=SleepProbe ;;
  timer) CLASS=TimerProbe ;;
  production)
    # The production timer is Kotlin: build the mod first (bridge/, ./gradlew build).
    MOD_CLASSES="$HERE/../../bridge/build/classes/kotlin/main"
    STDLIB="$(find "$HOME/.gradle/caches/modules-2/files-2.1/org.jetbrains.kotlin/kotlin-stdlib" -name 'kotlin-stdlib-2.*.jar' ! -name '*-sources.jar' | sort | tail -1)"
    [ -d "$MOD_CLASSES" ] && [ -n "$STDLIB" ] || { echo "build the mod first: (cd bridge && ./gradlew build)" >&2; exit 2; }
    "$JAVA_HOME/bin/javac" -J-Djava.awt.headless=true --release 21 -cp "$LIB/lwjgl-3.3.3.jar:$MOD_CLASSES" -d "$HERE/build/classes" \
      "$HERE/src/MacFrameTimerProbe.java"
    exec "$JAVA_HOME/bin/java" -Djava.awt.headless=true -cp "$CP:$MOD_CLASSES:$STDLIB" dev.clef.bridge.MacFrameTimerProbe
    ;;
  *) echo "usage: run_sleep_probe.sh sleep|timer|production" >&2; exit 2 ;;
esac
"$JAVA_HOME/bin/javac" -J-Djava.awt.headless=true --release 21 -cp "$LIB/lwjgl-3.3.3.jar" -d "$HERE/build/classes" "$HERE/src/$CLASS.java"
exec "$JAVA_HOME/bin/java" -Djava.awt.headless=true -cp "$CP" "$CLASS"
