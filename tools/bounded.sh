#!/usr/bin/env bash
# Usage: bounded.sh COMMAND [ARG...]
# Runs COMMAND, a gate, a test run or a build, in its own scope of the user's systemd manager with a limit on memory, swap and tasks (processes and threads), so a runaway command ends at the limit and not at the host's.
# A command that starts itself over and over (a launcher script that runs its own file) reached 9,000 processes and 8 GB before the memory limit ended it, ten times in one afternoon.
# BOUNDED_MEMORY_MAX and BOUNDED_TASKS_MAX change the limits. 4096 tasks is far above what the gate and the live runs use.
# BOUNDED_UNIT names the scope (BOUNDED_UNIT.scope), so `systemctl --user stop BOUNDED_UNIT.scope` stops it, and a second command of the same name is refused while it runs. COMMAND does not inherit it, so a bounded.sh that COMMAND runs (a gate's tests) gets a scope of its own.
set -euo pipefail
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
unit="${BOUNDED_UNIT:-}"
unset BOUNDED_UNIT
exec systemd-run --user --scope --quiet --collect ${unit:+"--unit=$unit"} \
	-p "MemoryMax=${BOUNDED_MEMORY_MAX:-8G}" -p MemorySwapMax=0 -p "TasksMax=${BOUNDED_TASKS_MAX:-4096}" \
	-- "$@"
