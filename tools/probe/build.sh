#!/bin/sh
# Builds Probe.class against LWJGL 3.3.3 from Maven Central (the version Minecraft 1.21.11 ships).
# Jars are fetched into build/lib; nothing is installed globally.
set -eu
cd "$(dirname "$0")"
JAVA_HOME="${JAVA_HOME:-/Users/USER/Library/Java/JavaVirtualMachines/temurin-21.0.9/Contents/Home}"
LIB=build/lib
mkdir -p "$LIB" build/classes
MAVEN=https://repo1.maven.org/maven2/org/lwjgl
for artifact in lwjgl lwjgl-glfw lwjgl-opengl; do
  for suffix in "" "-natives-macos-arm64"; do
    jar="$artifact-3.3.3$suffix.jar"
    [ -f "$LIB/$jar" ] || curl -fsSL -o "$LIB/$jar" "$MAVEN/$artifact/3.3.3/$jar"
  done
done
"$JAVA_HOME/bin/javac" --release 21 -d build/classes -cp "$LIB/lwjgl-3.3.3.jar:$LIB/lwjgl-glfw-3.3.3.jar:$LIB/lwjgl-opengl-3.3.3.jar" src/Probe.java
echo "built tools/probe/build/classes/Probe.class"
