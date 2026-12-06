#!/usr/bin/env bash
# Runs inside cage (client/linux/run.sh). Usage: in_cage.sh LOG COMMAND...
# Sets the output to the requested client resolution, points the game at the system Mesa (or LAMO_CLIENT_MESA's) and focuses its window, which XWayland input needs.
set -u
log=$1; shift
export PATH=$LAMO_TOOLS/bin:$PATH
wlr-randr --output HEADLESS-1 --custom-mode "$LAMO_CLIENT_RESOLUTION"
# The JDK is on the pinned glibc, so it loads /run/opengl-driver (Mesa). LWJGL's GLFW dlopens libX11 and libGL.so.1, which NixOS has no global lib dir for.
# LAMO_CLIENT_MESA (--renderer llvmpipe) is the pinned Mesa instead, drawing in software: glvnd's libGL.so.1 is told to take Mesa's GLX.
if [[ -n ${LAMO_CLIENT_MESA:-} ]]; then
  export LD_LIBRARY_PATH=$LAMO_CLIENT_MESA/lib:$LAMO_TOOLS/lib __GLX_VENDOR_LIBRARY_NAME=mesa LIBGL_ALWAYS_SOFTWARE=1 GALLIUM_DRIVER=llvmpipe
else
  export LD_LIBRARY_PATH=/run/opengl-driver/lib:$LAMO_TOOLS/lib
fi
xdotool search --sync --onlyvisible --class Minecraft windowfocus > /dev/null 2>&1 &
focus=$!
# Cage ends when every process it started, this one's children too, has let go of it. A game that exits before its window shows
# would otherwise leave xdotool waiting for that window, and cage running with no game.
"$@" > "$log" 2>&1
status=$?
kill "$focus" 2> /dev/null
exit "$status"
