#!/usr/bin/env bash
# Runs OpenClaw for the swarm's director (RUNBOOK.md, "OpenClaw director"): `tools/director/openclaw.sh gateway run` starts its Gateway in the
# foreground; any other arguments are an OpenClaw command against it (`agent --agent main --message TEXT`, `tui`, `cron list`).
# State lives in DIRECTOR_HOME (default ~/lamo/openclaw-director), never in git. Needs Node 24 (nix) and the checkout's .env (the model routes).
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
home=${DIRECTOR_HOME:-$HOME/lamo/openclaw-director}
version=2026.11.6
node_bin=$(nix build --no-link --print-out-paths nixpkgs#nodejs_24)/bin

export PATH="$node_bin:$PATH"
export DIRECTOR_HOME="$home" DIRECTOR_REPO="$repo"
export DIRECTOR_BUN=${DIRECTOR_BUN:-$(command -v bun)}
export DIRECTOR_MODEL=${DIRECTOR_MODEL:-cerebras/moonshotai-kimi-k3.1-pro-trial}
export OPENCLAW_STATE_DIR="$home/state" OPENCLAW_CONFIG_PATH="$home/state/openclaw.json"
export OPENCLAW_NO_AUTO_UPDATE=1 OPENCLAW_DISABLE_BONJOUR=1 OPENCLAW_DISABLE_CRON_HOST_EXECUTION=1

mkdir -p "$home/state/workspace/memory" "$home/swarm"

if [[ ! -x "$home/pkg/node_modules/.bin/openclaw" ]]; then
	npm install --prefix "$home/pkg" --no-fund --no-audit "openclaw@$version"
fi

# The model routes' pairs only, from the checkout's .env: OpenClaw gets no other key.
for name in CEREBRAS_BASE_URL CEREBRAS_API_KEY ANTHROPIC_BASE_URL ANTHROPIC_API_KEY; do
	export "$name=$(sed -n "s/^$name=//p" "$repo/.env" | tail -1)"
done

if [[ ! -f "$home/state/gateway-token" ]]; then
	(umask 077 && head -c 24 /dev/urandom | base64 | tr -d '/+=' >"$home/state/gateway-token")
fi
OPENCLAW_GATEWAY_TOKEN=$(cat "$home/state/gateway-token")
export OPENCLAW_GATEWAY_TOKEN

# Another chat channel than the TUI and CLI, if one is wanted: $home/channels.json is its OpenClaw `channels` block, $home/channels.env its secrets.
if [[ -f "$home/channels.env" ]]; then
	set -a
	# shellcheck source=/dev/null
	. "$home/channels.env"
	set +a
fi

"$DIRECTOR_BUN" "$repo/tools/src/director-config.ts" "$OPENCLAW_CONFIG_PATH"
# The agent's own settings, beside its sessions: how long a turn waits out a model's Retry-After before it falls back.
mkdir -p "$home/state/agents/main/agent"
cp "$repo/tools/director/agent-settings.json" "$home/state/agents/main/agent/settings.json"

if [[ ${1:-} == gateway ]]; then
	cp "$repo"/tools/director/workspace/*.md "$home/state/workspace/"
	if [[ ! -f "$home/swarm/director.json" ]]; then
		printf '{\n  "checkout": "%s",\n  "spec": "%s",\n  "world": "swarm-world",\n  "max_seconds": 1200,\n  "lock": "%s",\n  "shots": "%s"\n}\n' \
			"$repo" "$repo/liveeval/specs/director-lamo_e.json" "$HOME/lamo/tmp/live-lamo_e.lock" "$home/state/workspace/shots" >"$home/swarm/director.json"
	fi
fi

exec node "$home/pkg/node_modules/openclaw/openclaw.mjs" "$@"
