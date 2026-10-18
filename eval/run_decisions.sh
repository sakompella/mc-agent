#!/usr/bin/env bash
# Usage, from the repo root: eval/run_decisions.sh <openrouter-slug> <output.jsonl> [variants...]
# Live check first: two cases with and without the image. Stops if input tokens don't rise with the image,
# prints the cost estimate for the whole set, then runs it. Loads the main checkout's .env by path.
# MANIFEST names another case set (default eval/manifest.jsonl, the 168 scenes).
set -euo pipefail
slug=$1; out=$2; shift 2; variants=${*:-base}
set -a; . "${ENV_FILE:-$HOME/repos/projects/mc-agent-tampering/.env}"; set +a
export DECISIONS_MODEL=$slug
case $slug in *:free) export EVAL_REQUESTS_PER_MINUTE=${EVAL_REQUESTS_PER_MINUTE:-18};; esac
manifest=${MANIFEST:-eval/manifest.jsonl}
check=$(mktemp -d)
python3 eval/eval_run.py --backend decisions --manifest "$manifest" --variants base --limit 2 --output "$check/image.jsonl"
python3 eval/eval_run.py --backend decisions --manifest "$manifest" --variants base --limit 2 --no-image --output "$check/text.jsonl"
python3 - "$check" "$manifest" <<'PY'
import json, sys
folder, manifest = sys.argv[1:3]
image = [json.loads(l)["usage"] for l in open(f"{folder}/image.jsonl")]
text = [json.loads(l)["usage"] for l in open(f"{folder}/text.jsonl")]
print("input tokens with image", [u.get("input_tokens") for u in image], "without", [u.get("input_tokens") for u in text])
if not all(a.get("input_tokens", 0) > b.get("input_tokens", 0) + 100 for a, b in zip(image, text)):
    sys.exit("input tokens did not rise with the image, so the image may be dropped")
cases = sum(1 for _ in open(manifest))
check_cost = sum(u.get("cost") or 0 for u in image + text)
print(f"live check cost USD {check_cost:.6f}; estimated USD per variant ({cases} cases): {cases / 2 * sum(u.get('cost') or 0 for u in image):.4f}")
PY
python3 eval/eval_run.py --backend decisions --manifest "$manifest" --variants $variants --concurrency "${CONCURRENCY:-1}" --output "$out"
