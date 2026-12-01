#!/bin/sh
# Runs the LWJGL probe under the guard. Run build.sh first. Usage: run_probe.sh init|fbo
# Guard exit codes: 0 probe ok, 10 probe failed (see its JSON), 20 deadline,
# 30 frontmost, 31 on-screen window, 32 sampling error, 33 no handshake.
set -eu
MODE="${1:?usage: run_probe.sh init|fbo}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
JAVA="${JAVA_HOME:-$HOME/Library/Java/JavaVirtualMachines/temurin-21.0.9/Contents/Home}/bin/java"
LIB="$HERE/build/lib"
OUT="$ROOT/logs/probe"
mkdir -p "$OUT"
STAMP="$(date +%Y%m%d-%H%M%S)"
HANDSHAKE="$OUT/handshake-$MODE-$STAMP"
CP="$HERE/build/probes.jar:$LIB/lwjgl-3.3.3.jar:$LIB/lwjgl-glfw-3.3.3.jar:$LIB/lwjgl-opengl-3.3.3.jar:$LIB/lwjgl-3.3.3-natives-macos-arm64.jar:$LIB/lwjgl-glfw-3.3.3-natives-macos-arm64.jar:$LIB/lwjgl-opengl-3.3.3-natives-macos-arm64.jar"

case "$MODE" in
  init) HS_ARGS="" ;;
  fbo) HS_ARGS="--handshake-file $HANDSHAKE --handshake-ms 2500" ;;
  *) echo "mode must be init or fbo" >&2; exit 2 ;;
esac

# shellcheck disable=SC2086 # HS_ARGS is empty or several arguments, so it must split
exec "$ROOT/tools/guard/guard" --deadline-ms 3000 $HS_ARGS --log "$OUT/guard-$MODE-$STAMP.jsonl" -- \
  "$JAVA" -XstartOnFirstThread -Djava.awt.headless=true -Dapple.awt.UIElement=true \
  -Dorg.lwjgl.system.SharedLibraryExtractPath="$HERE/build/natives" \
  -Dlamo.handshake="$HANDSHAKE" \
  -cp "$CP" Probe "$MODE"
