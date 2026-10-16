#!/bin/sh
# Builds build/probes.jar (Probe, SleepProbe, TimerProbe) against LWJGL 3.3.3 from Maven Central
# (the version Minecraft 1.21.11 ships). Jars are fetched into build/lib; nothing is installed globally.
# The jar bundles the Kotlin runtime, so it only needs LWJGL beside it. Skips the compile when the jar is current.
set -eu
cd "$(dirname "$0")"
LIB=build/lib
mkdir -p "$LIB"
MAVEN=https://repo1.maven.org/maven2/org/lwjgl
for artifact in lwjgl lwjgl-glfw lwjgl-opengl; do
  for suffix in "" "-natives-macos-arm64"; do
    jar="$artifact-3.3.3$suffix.jar"
    [ -f "$LIB/$jar" ] || curl -fsSL -o "$LIB/$jar" "$MAVEN/$artifact/3.3.3/$jar"
  done
done
if [ -f build/probes.jar ] && [ -z "$(find src/Probe.kt src/SleepProbe.kt src/TimerProbe.kt -newer build/probes.jar)" ]; then
  echo "tools/probe/build/probes.jar is current"
  exit 0
fi
./kotlinc.sh -jvm-target 21 -include-runtime -nowarn \
  -cp "$LIB/lwjgl-3.3.3.jar:$LIB/lwjgl-glfw-3.3.3.jar:$LIB/lwjgl-opengl-3.3.3.jar" \
  -d build/probes.jar src/Probe.kt src/SleepProbe.kt src/TimerProbe.kt
echo "built tools/probe/build/probes.jar"
