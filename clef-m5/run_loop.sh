#!/bin/bash
# Usage: ./run_loop.sh [duration_s=60] [WxH=640x360] [extra loop_test.py args]
# Sends each decision to the bridge (--act). Needs .bridge-token (mode 600).
# Runs one Clef process and exits when the duration ends.
set -euo pipefail
cd "$(dirname "$0")"
export PATH=/opt/homebrew/bin:$PATH HF_HOME="$PWD/.hf-cache"
DURATION="${1:-60}"
SIZE="${2:-640x360}"
shift $(( $# > 2 ? 2 : $# ))
exec uv run python loop_test.py --bridge --size "$SIZE" --duration "$DURATION" --frames-out results/live_frames --act "$@"
