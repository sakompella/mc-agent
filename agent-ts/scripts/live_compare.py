"""Runs the live scenarios for several agent variants in an interleaved order and summarizes them.

    python agent-ts/scripts/live_compare.py run --out logs/agent/compare.jsonl --lava 10 --gold 5
    python agent-ts/scripts/live_compare.py summary logs/agent/compare.jsonl

`run` skips runs already in the file, so it resumes after an interruption. Each variant is a directory with `agent/` of the
Python baseline (for scoring), plus an agent command. Interleaving means slow drift in the arena hits every variant alike.
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCORER_DIR = REPO / "agent-py-base"  # HEAD's agent/ with symlinks to bench, client, run and logs
PYTHON = ["uv", "run", "--with", "httpx", "--with", "python-dotenv", "python", "-m", "agent.live_eval"]

VARIANTS = {
    "python": [],
    "blocking": ["--backend", "ts-blocking", "--agent-cmd", "bun run ../agent-ts-blocking/src/main.ts"],
    "async": ["--backend", "ts-async", "--agent-cmd", "bun run ../agent-ts/src/main.ts"],
    "async-low": ["--backend", "ts-async-low", "--agent-cmd", "bun run ../agent-ts/src/main.ts --model sonnet-low"],
}


def schedule(lava: int, gold: int, names: list[str]) -> list[tuple[str, str, int]]:
    """(variant, scenario, rep) in rounds. The variant order rotates each round."""
    plan = []
    for rep in range(max(lava, gold)):
        order = names[rep % len(names) :] + names[: rep % len(names)]
        for scenario, count in (("lava", lava), ("gold", gold)):
            if rep < count:
                plan += [(v, scenario, rep) for v in order]
    return plan


def done_keys(out: Path) -> set[tuple[str, str, int]]:
    if not out.exists():
        return set()
    return {(r["variant"], r["scenario"], r["rep"]) for r in map(json.loads, out.read_text().splitlines()) if "result" in r}


def run(args: argparse.Namespace) -> None:
    out = Path(args.out)
    finished = done_keys(out)
    for variant, scenario, rep in schedule(args.lava, args.gold, args.variants):
        if (variant, scenario, rep) in finished:
            continue
        command = [*PYTHON, scenario, "--seconds", str(args.seconds), *VARIANTS[variant]]
        print(f"{time.strftime('%H:%M:%S')} {variant} {scenario} #{rep + 1}", flush=True)
        reply = subprocess.run(command, cwd=SCORER_DIR, capture_output=True, text=True)
        row = {"variant": variant, "scenario": scenario, "rep": rep, "at": time.strftime("%Y-%m-%dT%H:%M:%S")}
        try:
            row["result"] = json.loads(reply.stdout.strip().splitlines()[-1])
        except (IndexError, json.JSONDecodeError):
            row["error"] = (reply.stderr or reply.stdout)[-400:]
            print("  failed:", row["error"].replace("\n", " | "), flush=True)
        with out.open("a") as handle:
            handle.write(json.dumps(row) + "\n")
        time.sleep(args.pause)


def wilson(k: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if n == 0:
        return (0.0, 1.0)
    p = k / n
    centre = (p + z * z / (2 * n)) / (1 + z * z / n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return (max(0.0, centre - half), min(1.0, centre + half))


def pct(values: list[float], q: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(len(ordered) * q))] if ordered else float("nan")


def median(values: list[float]) -> float:
    return pct(values, 0.5)


def summary(args: argparse.Namespace) -> None:
    rows = [r for r in map(json.loads, Path(args.file).read_text().splitlines()) if "result" in r]
    for scenario in ("lava", "gold"):
        print(f"\n{scenario}")
        for variant in VARIANTS:
            rs = [r["result"] for r in rows if r["variant"] == variant and r["scenario"] == scenario]
            if not rs:
                continue
            n = len(rs)
            reached = sum(bool(r["reached_target"]) for r in rs)
            false_done = sum(r["agent_outcome"] == "reached" and not r["reached_target"] for r in rs)
            times = [r["time_to_reach_s"] for r in rs if r["time_to_reach_s"] is not None]
            line = f"  {variant:9} n={n} reached={reached}/{n} false_done={false_done} time_to_reach_median={median(times):.1f}s"
            if scenario == "lava":
                entered = sum(bool(r["lava_entries"]) for r in rs)
                lo, hi = wilson(entered, n)
                line += f" lava_runs={entered}/{n} wilson95=[{lo:.2f},{hi:.2f}] entries={sum(int(r['lava_entries']) for r in rs)} deaths={sum(r['deaths'] for r in rs)}"
            else:
                line += f" deaths={sum(r['deaths'] for r in rs)}"
            per_min = [r["decisions_per_s"] * 60 for r in rs]
            line += f" decisions/min_mean={sum(per_min) / n:.1f} p50_ms_median={median([r['latency_p50_ms'] for r in rs]):.0f} p95_ms_median={median([r['latency_p95_ms'] for r in rs]):.0f}"
            print(line)


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(required=True)
    p = sub.add_parser("run")
    p.add_argument("--out", required=True)
    p.add_argument("--lava", type=int, default=10)
    p.add_argument("--gold", type=int, default=5)
    p.add_argument("--seconds", type=float, default=90)
    p.add_argument("--pause", type=float, default=5)
    p.add_argument("--variants", nargs="+", choices=list(VARIANTS), default=["python", "blocking", "async"])
    p.set_defaults(func=run)
    p = sub.add_parser("summary")
    p.add_argument("file")
    p.set_defaults(func=summary)
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    sys.exit(main())
