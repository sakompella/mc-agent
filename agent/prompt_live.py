"""Runs the live scenarios for several prompts in an interleaved order and summarizes them.

    uv run --with httpx python -m agent.prompt_live run --out logs/agent/prompt_live.jsonl [--cwd DIR]
    uv run --with httpx python -m agent.prompt_live summary logs/agent/prompt_live.jsonl

`run` skips runs already in the file, so it resumes after an interruption. Interleaving means slow drift in the arena hits every prompt alike.
`--cwd` is the directory holding the `agent/` package whose live_eval scores the runs (default: this repo).
"""

from __future__ import annotations

import argparse
import json
import statistics
import subprocess
import sys
import time
from pathlib import Path

from agent import sonnet
from agent.fast_eval import percentile, wilson

REPO = Path(__file__).resolve().parent.parent
LIVE_EVAL = [sys.executable, "-m", "agent.live_eval"]
SCENARIO_COUNTS = {"lava": 10, "gold": 5, "search": 5}


def schedule(counts: dict[str, int], prompts: list[str]) -> list[tuple[str, str, int]]:
    """(prompt, scenario, rep) in rounds. The prompt order rotates each round."""
    plan = []
    for rep in range(max(counts.values())):
        order = prompts[rep % len(prompts) :] + prompts[: rep % len(prompts)]
        plan += [(p, scenario, rep) for scenario, n in counts.items() if rep < n for p in order]
    return plan


def done_keys(out: Path) -> set[tuple[str, str, int]]:
    if not out.exists():
        return set()
    return {(r["prompt"], r["scenario"], r["rep"]) for r in map(json.loads, out.read_text().splitlines()) if "result" in r}


def run(args: argparse.Namespace) -> None:
    out = Path(args.out)
    finished = done_keys(out)
    counts = {"lava": args.lava, "gold": args.gold, "search": args.search}
    for prompt, scenario, rep in schedule(counts, args.prompts):
        if (prompt, scenario, rep) in finished:
            continue
        command = [*LIVE_EVAL, scenario, "--seconds", str(args.seconds), "--agent-args", f"--prompt {prompt}"]
        print(f"{time.strftime('%H:%M:%S')} {prompt} {scenario} #{rep + 1}", flush=True)
        reply = subprocess.run(command, cwd=args.cwd, capture_output=True, text=True)
        row = {"prompt": prompt, "scenario": scenario, "rep": rep, "at": time.strftime("%Y-%m-%dT%H:%M:%S")}
        try:
            row["result"] = json.loads(reply.stdout.strip().splitlines()[-1])
        except (IndexError, json.JSONDecodeError):
            row["error"] = (reply.stderr or reply.stdout)[-400:]
            print("  failed:", row["error"].replace("\n", " | "), flush=True)
        with out.open("a") as handle:
            handle.write(json.dumps(row) + "\n")
        time.sleep(args.pause)


def step_rows(results: list[dict]) -> list[dict]:
    return [json.loads(line) for r in results for line in Path(r["log"]).read_text().splitlines()]


def summarize(results: list[dict], scenario: str) -> dict:
    n = len(results)
    steps = step_rows(results)
    latencies = [s["latency_ms"] for s in steps]
    usage = [s["usage"] or {} for s in steps]
    thinking = [(u.get("output_tokens_details") or {}).get("thinking_tokens", 0) for u in usage]
    times = [r["time_to_reach_s"] for r in results if r["time_to_reach_s"] is not None]
    out = {
        "runs": n,
        "reached": sum(bool(r["reached_target"]) for r in results),
        "false_done": sum(r["agent_outcome"] == "reached" and not r["reached_target"] for r in results),
        "deaths": sum(r["deaths"] for r in results),
        "time_to_reach_median_s": statistics.median(times) if times else None,
        "decisions_per_min": round(statistics.mean(r["decisions_per_s"] * 60 for r in results), 1),
        "latency_p50_ms": round(statistics.median(latencies)),
        "latency_p95_ms": percentile(latencies, 0.95),
        "output_tokens_per_call": round(statistics.mean(u.get("output_tokens", 0) for u in usage), 1),
        "thinking_tokens_per_call": round(statistics.mean(thinking), 1),
        "reason_words_mean": round(statistics.mean(len(s["reason"].split()) for s in steps), 1),
        "first_control": [step_rows([r])[0]["control"] for r in results],
    }
    if scenario == "lava":
        entered = sum(bool(r["lava_entries"]) for r in results)
        out |= {"lava_runs": entered, "lava_wilson95": [round(x, 2) for x in wilson(entered, n)], "lava_entries": sum(int(r["lava_entries"]) for r in results)}
    return out


def summary(args: argparse.Namespace) -> dict:
    rows = [r for r in map(json.loads, Path(args.file).read_text().splitlines()) if "result" in r]
    report = {}
    for prompt in dict.fromkeys(r["prompt"] for r in rows):
        for scenario in SCENARIO_COUNTS:
            results = [r["result"] for r in rows if r["prompt"] == prompt and r["scenario"] == scenario]
            if results:
                report[f"{prompt}/{scenario}"] = summarize(results, scenario)
    print(json.dumps(report, indent=1))
    return report


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(required=True)
    p = sub.add_parser("run")
    p.add_argument("--out", required=True)
    p.add_argument("--prompts", nargs="+", choices=sonnet.PROMPT_NAMES, default=["v01", "general"])
    for scenario, n in SCENARIO_COUNTS.items():
        p.add_argument(f"--{scenario}", type=int, default=n)
    p.add_argument("--seconds", type=float, default=90)
    p.add_argument("--pause", type=float, default=5)
    p.add_argument("--cwd", default=str(REPO))
    p.set_defaults(func=run)
    p = sub.add_parser("summary")
    p.add_argument("file")
    p.set_defaults(func=summary)
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
