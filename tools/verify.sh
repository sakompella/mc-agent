#!/usr/bin/env bash
# tools/verify.sh [BASE]    merge gate: checks and tests over every file changed since BASE (default origin/main)
# tools/verify.sh --staged  pre-commit: checks over the staged contents, no tests
# The checks are tools/src/verify.ts, run by Bun from PATH or from the checkout's Nix dev shell.
root=$(git rev-parse --show-toplevel) || exit 1
if command -v bun >/dev/null 2>&1; then
    exec bun "$root/tools/src/lamo.ts" verify "$@"
elif command -v nix >/dev/null 2>&1; then
    exec nix develop "$root" -c bun "$root/tools/src/lamo.ts" verify "$@"
elif [[ ${1-} == --staged ]]; then
    printf 'skip verify: Bun and Nix unavailable; checking whitespace only\n' >&2
    exec git diff --cached --check
fi
printf 'verify: Bun and Nix unavailable\n' >&2
exit 1
