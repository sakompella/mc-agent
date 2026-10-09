"""Interleaves live runs of the Python v0.1 agent (control) and this harness, then summarizes them.

    cd <repo root> && python agent-ts-blocking/scripts/live_compare.py run --out logs/agent/blocking_port.jsonl --lava 10 --gold 5
    python agent-ts-blocking/scripts/live_compare.py summary logs/agent/blocking_port.jsonl

`run` skips runs already in the file, so it resumes after an interruption. Each run is `agent.live_eval` with
`--agent-cmd`. live_eval holds the arena lock, so runs from other workers queue. Alternating the order each round
spreads slow drift in the arena over both variants.
"""

from __future__ import annotations

import argparse
import json
import math
import statistics
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
EVAL = ["uv", "run", "--with", "httpx", "--with", "python-dotenv", "python", "-m", "agent.live_eval"]
VARIANTS = {
    "python": ["--backend", "sonnet"],
    "blocking": ["--backend", "ts-blocking-v01", "--agent-cmd", "bun run agent-ts-blocking/src/main.ts"],
}


def schedule(lava: int, gold: int) -> list[tuple[str, str, int]]:
    """(variant, scenario, rep). The variant order flips each round."""
    names = list(VARIANTS)
    plan = []
    for rep in range(max(lava, gold)):
        order = names if rep % 2 == 0 else names[::-1]
        for scenario, count in (("lava", lava), ("gold", gold)):
            if rep < count:
                plan += [(v, scenario, rep) for v in order]
    return plan


def finished(out: Path) -> set[tuple[str, str, int]]:
    rows = map(json.loads, out.read_text().splitlines()) if out.exists() else []
    return {(r["variant"], r["scenario"], r["rep"]) for r in rows if "result" in r}


def run(args: argparse.Namespace) -> None:
    out = Path(args.out)
    for variant, scenario, rep in schedule(args.lava, args.gold):
        if (variant, scenario, rep) in finished(out):
            continue
        print(f"{time.strftime('%H:%M:%S')} {variant} {scenario} #{rep + 1}", flush=True)
        reply = subprocess.run([*EVAL, scenario, "--seconds", str(args.seconds), *VARIANTS[variant]], cwd=REPO, capture_output=True, text=True)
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


def step_lines(result: dict) -> list[dict]:
    return [json.loads(line) for line in Path(result["log"]).read_text().splitlines()]


def preceding_steps(result: dict) -> list[str]:
    """For each lava entry, the last step that began before it, as `#index control amount`. Needs the positions sidecar."""
    sidecar = Path(result["log"]).with_suffix(".positions.jsonl")
    if not sidecar.exists():
        return []
    started_wall = json.loads(sidecar.read_text().splitlines()[0])["started_wall"]
    lines = step_lines(result)
    walls = [datetime.fromisoformat(line["t"]).timestamp() for line in lines]
    found = []
    for entry in result["lava_entry_t"]:
        index = max((i for i, wall in enumerate(walls) if wall <= started_wall + entry), default=None)
        found.append("before any step" if index is None else f"#{index} {lines[index]['control']} {lines[index]['amount'] or ''}".strip())
    return found


def behavior(results: list[dict]) -> dict:
    """What the model chose, pooled over a variant's runs. Sol's report compares these across agents."""
    lines = [line for r in results for line in step_lines(r)]
    ok = [line for line in lines if not line["error"]]
    moves = [line for line in ok if line["control"] in ("forward", "jump_forward")]
    turns = [line for line in ok if line["control"] in ("turn_left", "turn_right")]
    thinking = [(line["usage"] or {}).get("output_tokens_details", {}).get("thinking_tokens") for line in ok]
    thinking = [t for t in thinking if t is not None]
    return {
        "calls": len(lines),
        "forward_1000_share": sum(line["amount"] == 1000 for line in moves) / max(1, len(moves)),
        "turn_15_share": sum(line["amount"] == 15 for line in turns) / max(1, len(turns)),
        "thinking_tokens_per_call": statistics.mean(thinking) if thinking else float("nan"),
        "reason_chars_median": statistics.median(len(line["reason"]) for line in ok) if ok else float("nan"),
        "latency_p50_ms": pct([line["latency_ms"] for line in lines], 0.5),
        "latency_p95_ms": pct([line["latency_ms"] for line in lines], 0.95),
        "timeouts": sum(line["timeout"] for line in lines),
        "errors": sum(bool(line["error"]) and not line["timeout"] for line in lines),
    }


def first_controls(results: list[dict]) -> str:
    firsts = [step_lines(r)[0] for r in results if step_lines(r)]
    counts: dict[str, int] = {}
    for line in firsts:
        key = f"{line['control']} {line['amount'] or ''}".strip()
        counts[key] = counts.get(key, 0) + 1
    return ", ".join(f"{k} x{v}" for k, v in sorted(counts.items(), key=lambda kv: -kv[1]))


def summary(args: argparse.Namespace) -> None:
    rows = [r for r in map(json.loads, Path(args.file).read_text().splitlines()) if "result" in r]
    for scenario in ("lava", "gold"):
        print(f"\n{scenario}")
        for variant in VARIANTS:
            results = [r["result"] for r in rows if r["variant"] == variant and r["scenario"] == scenario]
            if not results:
                continue
            n = len(results)
            reached = sum(bool(r["reached_target"]) for r in results)
            false_done = sum(r["agent_outcome"] == "reached" and not r["reached_target"] for r in results)
            times = [r["time_to_reach_s"] for r in results if r["time_to_reach_s"] is not None]
            line = f"  {variant:9} n={n} reached={reached}/{n} false_done={false_done} time_to_reach_median={pct(times, 0.5):.1f}s deaths={sum(r['deaths'] for r in results)}"
            if scenario == "lava":
                entered = sum(bool(r["lava_entries"]) for r in results)
                lo, hi = wilson(entered, n)
                line += f" lava_runs={entered}/{n} wilson95=[{lo:.2f},{hi:.2f}] entries={sum(int(r['lava_entries']) for r in results)}"
            per_min = [r["decisions_per_s"] * 60 for r in results]
            line += f" decisions/min={sum(per_min) / n:.1f}"
            print(line)
            print("            behavior:", {k: round(v, 2) for k, v in behavior(results).items()})
            print("            first control:", first_controls(results))
            if scenario == "lava":
                for i, r in enumerate(results):
                    if r["lava_entries"]:
                        print(f"            run {i} entries={r['lava_entries']} first entry at {r['lava_entry_t'][0]}s after: {', '.join(preceding_steps(r)[:1])}")


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(required=True)
    p = sub.add_parser("run")
    p.add_argument("--out", required=True)
    p.add_argument("--lava", type=int, default=10)
    p.add_argument("--gold", type=int, default=5)
    p.add_argument("--seconds", type=float, default=90)
    p.add_argument("--pause", type=float, default=5)
    p.set_defaults(func=run)
    p = sub.add_parser("summary")
    p.add_argument("file")
    p.set_defaults(func=summary)
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    sys.exit(main())
