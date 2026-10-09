"""Offline comparison of the agent prompts on eval cases, scored on the eval's action question.

    uv run --with httpx python -m agent.prompt_eval run [--prompts v01 general] [--size 40] [--rounds 2]
    uv run --with httpx python -m agent.prompt_eval report

Each call is the real agent request (`sonnet.build_request`, no memory) with the case objective and its PNG. The control the reply parses to
is mapped to the eval's 9 actions the way `fast_eval` does, and scored against the case's acceptable set.
"""

from __future__ import annotations

import argparse
import json
import os
import statistics
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from agent import sonnet
from agent.fast_eval import EVAL_DIR, SEED, TURN_OK_CATEGORIES, paired, percentile, pick_ids, wilson
from agent.vote_eval import action_question

RESULTS = EVAL_DIR / "results" / os.environ.get("PROMPT_EVAL_RESULTS", "prompt_eval.jsonl")
CONTROL_TO_EVAL = {
    "forward": "forward", "jump_forward": "jump_forward", "back_off": "backward", "strafe_left": "strafe_left",
    "strafe_right": "strafe_right", "turn_left": "forward_left", "turn_right": "forward_right",
    "stop": "stop", "done": "stop", "close_menu": "close_menu",
}
TURNS = ("turn_left", "turn_right")
AWAY = {"stop", "backward", "strafe_left", "strafe_right"}
WORKERS = 4


def score(case: dict, action: sonnet.Action) -> dict:
    """A reply that did not parse, and `respawn`, are wrong. `lenient` also accepts a turn away from a hazard, obstacle or hostile."""
    acceptable = set(action_question(case)["acceptable"])
    invalid = action.reason.startswith(("invalid action", "unparsable reply"))
    chosen = None if invalid else CONTROL_TO_EVAL.get(action.control)
    turn_ok = action.control in TURNS and case["category"] in TURN_OK_CATEGORIES and bool(acceptable & AWAY) and not invalid
    return {"eval_action": chosen, "invalid": invalid, "correct": chosen in acceptable, "correct_lenient": chosen in acceptable or turn_ok}


def one_call(endpoint: sonnet.Endpoint, prompt: sonnet.Prompt, case: dict, round_: int) -> dict:
    png = (EVAL_DIR / case["image"]).read_bytes()
    request = sonnet.build_request(case["objective"], png, [], prompt)
    started = time.perf_counter()
    try:
        text, usage = endpoint.text(request)
        error = None
    except Exception as e:
        text, usage, error = "", {}, f"{type(e).__name__}: {e}"[:200]
    latency_ms = round((time.perf_counter() - started) * 1000)
    action = sonnet.parse_action(text)
    return {"prompt": prompt.name, "round": round_, "id": case["id"], "category": case["category"], "reply": text[:600], "control": action.control,
            "reason_words": len(action.reason.split()), "notes_words": len(action.notes.split()), "acceptable": action_question(case)["acceptable"],
            "latency_ms": latency_ms, "usage": usage, "error": error, **score(case, action)}


def run(prompts: list[str], size: int, rounds: int) -> None:
    cases = {c["id"]: c for c in map(json.loads, (EVAL_DIR / "manifest.jsonl").read_text().splitlines())}
    ids = pick_ids(list(cases.values()), size, SEED)
    endpoint = sonnet.Endpoint(sonnet.api_key(), timeout_s=60)
    jobs = [(sonnet.load_prompt(p), cases[i], r) for r in range(1, rounds + 1) for i in ids for p in prompts]
    RESULTS.parent.mkdir(parents=True, exist_ok=True)
    with RESULTS.open("a") as out, ThreadPoolExecutor(WORKERS) as pool:
        for row in pool.map(lambda job: one_call(endpoint, *job), jobs):
            out.write(json.dumps(row) + "\n")
            out.flush()


def summarize(rows: list[dict]) -> dict:
    ok = [r for r in rows if not r["error"]]
    tokens = lambda key: sum((r["usage"] or {}).get(key, 0) for r in ok) / len(ok)
    thinking = sum(((r["usage"] or {}).get("output_tokens_details") or {}).get("thinking_tokens", 0) for r in ok) / len(ok)
    entry = {"calls": len(ok), "errors": len(rows) - len(ok), "invalid": sum(r["invalid"] for r in ok),
             "latency_p50_ms": round(statistics.median(r["latency_ms"] for r in ok)), "latency_p95_ms": percentile([r["latency_ms"] for r in ok], 0.95),
             "output_tokens_per_call": round(tokens("output_tokens"), 1), "thinking_tokens_per_call": round(thinking, 1),
             "reason_words_mean": round(statistics.mean(r["reason_words"] for r in ok), 1)}
    for key in ("correct", "correct_lenient"):
        k = sum(r[key] for r in ok)
        entry[key] = {"k": k, "acc": round(k / len(ok), 3), "wilson": [round(x, 3) for x in wilson(k, len(ok))]}
    entry["by_category"] = {cat: round(sum(r["correct"] for r in ok if r["category"] == cat) / n, 2)
                            for cat in sorted({r["category"] for r in ok}) if (n := sum(r["category"] == cat for r in ok))}
    entry["by_round"] = {rd: sum(r["correct"] for r in ok if r["round"] == rd) for rd in sorted({r["round"] for r in ok})}
    return entry


def report(path: Path = RESULTS) -> dict:
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    by_prompt = {p: [r for r in rows if r["prompt"] == p] for p in dict.fromkeys(r["prompt"] for r in rows)}
    out = {p: summarize(rs) for p, rs in by_prompt.items()}
    if "v01" in by_prompt:
        keyed = lambda rs: [{**r, "id": f"{r['id']}#{r['round']}"} for r in rs if not r["error"]]
        for p, rs in by_prompt.items():
            if p != "v01":
                out[p]["vs_v01"] = paired(keyed(rs), keyed(by_prompt["v01"]))
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("run", "report"))
    parser.add_argument("--prompts", nargs="*", default=list(sonnet.PROMPT_NAMES))
    parser.add_argument("--size", type=int, default=40)
    parser.add_argument("--rounds", type=int, default=2)
    args = parser.parse_args()
    run(args.prompts, args.size, args.rounds) if args.command == "run" else print(json.dumps(report(), indent=1))


if __name__ == "__main__":
    main()
