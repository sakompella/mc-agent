#!/usr/bin/env bash
# Usage: tools/land.sh [--push] BRANCH [SUMMARY]
# Lands BRANCH, checked out in its own worktree, on main from the main checkout, after its merge gate passes: tools/src/land.ts, run by Bun.
root=$(git rev-parse --show-toplevel) || exit 1
if command -v bun >/dev/null 2>&1; then
    exec bun "$root/tools/src/lamo.ts" land "$@"
fi
exec nix develop "$root" -c bun "$root/tools/src/lamo.ts" land "$@"
