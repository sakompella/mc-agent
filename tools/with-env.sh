#!/usr/bin/env bash
# Usage: with-env.sh ENV_FILE COMMAND [ARG...]
# Runs COMMAND in the environment ENV_FILE sets up (~/lamo/env.sh on a host set up as in RUNBOOK.md): a boot unit starts with the user manager's bare one.
set -euo pipefail
# shellcheck source=/dev/null
source "$1"
shift
exec "$@"
