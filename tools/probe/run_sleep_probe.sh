#!/bin/sh
# No GUI initialization. Both probes finish in about six seconds; production takes three.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
JAVA_HOME="${JAVA_HOME:-$HOME/Library/Java/JavaVirtualMachines/temurin-21.0.9/Contents/Home}"
LIB="$HERE/build/lib"
LWJGL="$LIB/lwjgl-3.3.3.jar:$LIB/lwjgl-3.3.3-natives-macos-arm64.jar"
MODE="${1:-sleep}"
case "$MODE" in
  sleep) CLASS=SleepProbe ;;
  timer) CLASS=TimerProbe ;;
  production)
    # The production timer is Kotlin: build the mod first (mod/, ./gradlew build).
    MOD_CLASSES="$HERE/../../mod/build/classes/kotlin/main"
    [ -d "$MOD_CLASSES" ] || { echo "build the mod first: (cd mod && ./gradlew build)" >&2; exit 2; }
    "$HERE/build.sh" >&2
    "$HERE/kotlinc.sh" -jvm-target 21 -include-runtime -nowarn -cp "$LIB/lwjgl-3.3.3.jar:$MOD_CLASSES" \
      -d "$HERE/build/production-probe.jar" "$HERE/src/MacFrameTimerProbe.kt"
    exec "$JAVA_HOME/bin/java" -Djava.awt.headless=true -cp "$HERE/build/production-probe.jar:$LWJGL:$MOD_CLASSES" dev.lamo.MacFrameTimerProbe
    ;;
  *) echo "usage: run_sleep_probe.sh sleep|timer|production" >&2; exit 2 ;;
esac
"$HERE/build.sh" >&2
exec "$JAVA_HOME/bin/java" -Djava.awt.headless=true -cp "$HERE/build/probes.jar:$LWJGL" "$CLASS"
