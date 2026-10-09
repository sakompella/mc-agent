"""Offline behavior parity: one recorded lava-start frame, N calls through the Python path and N through this harness.

    cd <repo root> && uv run --with httpx --with python-dotenv python agent-ts-blocking/scripts/replay_step0.py [N] [OUT.jsonl]

Real model, real endpoint, no game and no bridge. Both paths run at the same time, so drift in the model hits both alike.
"""

from __future__ import annotations

import json
import statistics
import subprocess
import sys
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))
from agent import sonnet  # noqa: E402
from agent.bridge import Frame  # noqa: E402

PNG = REPO / "agent-ts-blocking/test/fixtures/lava-start.png"
OBJECTIVE = "walk to the gold block"


def python_call(brain: sonnet.Sonnet) -> dict:
    started = time.perf_counter()
    frame = Frame(1, PNG.read_bytes(), 90.0, time.monotonic())
    try:
        verdict = brain.decide(OBJECTIVE, frame, [])
    except Exception as e:  # a failed call is a row, not a crash
        return {"path": "python", "error": f"{type(e).__name__}: {e}"[:200]}
    thinking = verdict.usage.get("output_tokens_details", {}).get("thinking_tokens", 0)
    a = verdict.action
    return {"path": "python", "control": a.control, "amount": a.amount, "reason": a.reason, "error": None, "thinking_tokens": thinking, "output_tokens": verdict.usage.get("output_tokens"), "latency_ms": round((time.perf_counter() - started) * 1000)}


def ts_rows(n: int) -> list[dict]:
    out = subprocess.run(["bun", "scripts/replay_step0.ts", str(PNG), str(n)], cwd=REPO / "agent-ts-blocking", capture_output=True, text=True, check=True)
    return [json.loads(line) for line in out.stdout.splitlines() if line.startswith("{")]


def summary(rows: list[dict]) -> str:
    ok = [r for r in rows if not r.get("error")]
    opening = Counter(f"{r['control']} {r['amount']}" for r in ok)
    turns = [r["amount"] for r in ok if r["control"] == "turn_left"]
    return (
        f"n={len(rows)} errors={len(rows) - len(ok)} openings={dict(opening.most_common())} "
        f"turn_left_15={sum(t == 15 for t in turns)} turn_left_45={sum(t == 45 for t in turns)} "
        f"thinking_tokens mean={statistics.mean(r['thinking_tokens'] for r in ok):.0f} median={statistics.median(r['thinking_tokens'] for r in ok):.0f} zero={sum(r['thinking_tokens'] == 0 for r in ok)} "
        f"reason_chars median={statistics.median(len(r['reason']) for r in ok):.0f} latency_p50_ms={statistics.median(r['latency_ms'] for r in ok):.0f}"
    )


def main() -> None:
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 20
    out = Path(sys.argv[2] if len(sys.argv) > 2 else "/tmp/blocking_replay.jsonl")
    brain = sonnet.Sonnet(sonnet.Endpoint(sonnet.api_key()))
    with ThreadPoolExecutor(5) as pool:
        ts_future = pool.submit(ts_rows, n)
        py = list(pool.map(lambda _: python_call(brain), range(n)))
        ts = ts_future.result()
    out.write_text("".join(json.dumps(r) + "\n" for r in [*py, *ts]))
    print("python:", summary(py))
    print("ts:    ", summary(ts))


main()
