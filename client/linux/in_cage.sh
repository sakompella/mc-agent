#!/usr/bin/env bash
# Runs inside cage (client/linux/run.sh). Usage: in_cage.sh LOG COMMAND...
# Sets the output to 854x480, points the game at the system Mesa and focuses its window, which XWayland input needs.
set -u
log=$1; shift
export PATH=$LAMO_TOOLS/bin:$PATH
wlr-randr --output HEADLESS-1 --custom-mode 854x480
# The JDK is on the pinned glibc, so it loads /run/opengl-driver (Mesa). LWJGL's GLFW dlopens libX11 and libGL.so.1, which NixOS has no global lib dir for.
export LD_LIBRARY_PATH=/run/opengl-driver/lib:$LAMO_TOOLS/lib
xdotool search --sync --onlyvisible --class Minecraft windowfocus > /dev/null 2>&1 &
exec "$@" > "$log" 2>&1
