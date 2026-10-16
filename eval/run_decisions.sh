#!/usr/bin/env bash
# Usage, from the repo root: eval/run_decisions.sh <openrouter-slug> <output.jsonl> [variants...]
# Live check first: two cases with and without the image. Stops if input tokens don't rise with the image,
# prints the cost estimate for 168 cases, then runs the full set. Loads the main checkout's .env by path.
set -euo pipefail
slug=$1; out=$2; shift 2; variants=${*:-base}
set -a; . "${ENV_FILE:-$HOME/repos/projects/mc-agent-tampering/.env}"; set +a
export DECISIONS_MODEL=$slug
case $slug in *:free) export EVAL_REQUESTS_PER_MINUTE=${EVAL_REQUESTS_PER_MINUTE:-18};; esac
check=$(mktemp -d)
python3 eval/eval_run.py --backend decisions --variants base --limit 2 --output "$check/image.jsonl"
python3 eval/eval_run.py --backend decisions --variants base --limit 2 --no-image --output "$check/text.jsonl"
python3 - "$check" <<'PY'
import json, sys
folder = sys.argv[1]
image = [json.loads(l)["usage"] for l in open(f"{folder}/image.jsonl")]
text = [json.loads(l)["usage"] for l in open(f"{folder}/text.jsonl")]
print("input tokens with image", [u.get("input_tokens") for u in image], "without", [u.get("input_tokens") for u in text])
if not all(a.get("input_tokens", 0) > b.get("input_tokens", 0) + 100 for a, b in zip(image, text)):
    sys.exit("input tokens did not rise with the image, so the image may be dropped")
print(f"estimated USD per variant (168 cases): {84 * sum(u.get('cost') or 0 for u in image):.4f}")
PY
python3 eval/eval_run.py --backend decisions --variants $variants --concurrency "${CONCURRENCY:-1}" --output "$out"
