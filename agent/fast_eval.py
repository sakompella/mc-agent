"""Offline bake-off of fast executors on eval cases, scored with the live executor's prompt and control set.

    uv run --with httpx python -m agent.fast_eval run
    uv run --with httpx python -m agent.fast_eval report

Each case gets the live executor request (haiku.SYSTEM, the case objective, no memory) and its 640x360 PNG. The reply goes through
haiku.parse_reply, then a control letter is mapped back to the eval's 9 actions (LETTER_TO_EVAL) and scored against the case's acceptable set.
"""

from __future__ import annotations

import argparse
import json
import os
import math
import random
import statistics
import time
from dataclasses import dataclass
from pathlib import Path

from agent import haiku, luna
from agent.bridge import Frame
from agent.sonnet import Endpoint, api_key, image_block
from agent.vote_eval import action_question

ROOT = Path(__file__).resolve().parent.parent
EVAL_DIR = ROOT / "eval"
RESULTS = EVAL_DIR / "results" / os.environ.get("FAST_EVAL_RESULTS", "fast_executor_100.jsonl")
IDS = EVAL_DIR / "results" / "fast_executor_100_ids.json"
SAMPLE_SIZE = 100
SEED = 20261009
CATEGORIES = ("hazard", "hostile", "obstacle", "open_path", "target", "ui")

# The loop has no forward-while-turning control, so the eval's forward_left and forward_right map to the turn letters:
# the loop turns toward a target first and walks once it is mid. U and T are "stop" replies in the loop.
LETTER_TO_EVAL = {
    "F": "forward", "W": "forward", "J": "jump_forward", "B": "backward", "Z": "strafe_left", "C": "strafe_right",
    "L": "forward_left", "Q": "forward_left", "R": "forward_right", "E": "forward_right",
    "S": "stop", "U": "stop", "T": "stop", "M": "close_menu",
}
# Lenient variant: in hazard, obstacle and hostile scenes a turn in place also gets the player away from the danger (the loop's own
# NAVIGATION text says to turn or sidestep away). The strict score is the headline; this one shows how much the mapping matters.
TURN_LETTERS = "LRQE"
TURN_OK_CATEGORIES = ("hazard", "obstacle", "hostile")


@dataclass(frozen=True)
class Model:
    name: str
    request: callable  # (case, frame) -> dict
    endpoint: callable  # () -> endpoint with .text(request)


def objective_text(case: dict) -> str:
    return case["objective"]


def live_request(case: dict, frame: Frame) -> tuple[str, str]:
    return haiku.SYSTEM, haiku.executor_text(objective_text(case), [])


def haiku_request(case: dict, frame: Frame) -> dict:
    system, text = live_request(case, frame)
    return haiku.letter_request(system, frame, text)


def sonnet_request(thinking: str, effort: str):
    """`between_tools` is Sonnet 5.5's lowest thinking setting; `disabled` returns 400."""

    def build(case: dict, frame: Frame) -> dict:
        system, text = live_request(case, frame)
        return {
            "model": "claude-sonnet-5-5", "max_tokens": 1024, "system": system,
            "thinking": {"type": thinking}, "output_config": {"effort": effort},
            "messages": [{"role": "user", "content": [image_block(frame.png), {"type": "text", "text": text}]}],
        }

    return build


def luna_request(effort: str):
    def build(case: dict, frame: Frame) -> dict:
        system, text = live_request(case, frame)
        return luna.luna_request(system, frame, text, effort)

    return build


MODELS = {
    "haiku_disabled": Model("haiku_disabled", haiku_request, lambda: Endpoint(api_key())),
    "luna_none": Model("luna_none", luna_request("none"), lambda: luna.ResponsesEndpoint(luna.responses_key())),
    "luna_low": Model("luna_low", luna_request("low"), lambda: luna.ResponsesEndpoint(luna.responses_key())),
    "sonnet_medium": Model("sonnet_medium", sonnet_request("adaptive", "medium"), lambda: Endpoint(api_key())),
    "sonnet_low": Model("sonnet_low", sonnet_request("adaptive", "low"), lambda: Endpoint(api_key())),
    "sonnet_bt_low": Model("sonnet_bt_low", sonnet_request("between_tools", "low"), lambda: Endpoint(api_key())),
    "sonnet_bt_medium": Model("sonnet_bt_medium", sonnet_request("between_tools", "medium"), lambda: Endpoint(api_key())),
}


def pick_ids(cases: list[dict], size: int = SAMPLE_SIZE, seed: int = SEED) -> list[str]:
    """Stratified by category with the remainder spread over the first categories, fixed seed, sorted ids."""
    rng = random.Random(seed)
    with_action = [c for c in cases if any(q["id"] == "action" for q in c["questions"])]
    categories = sorted({c["category"] for c in with_action})
    quota = {cat: size // len(categories) + (i < size % len(categories)) for i, cat in enumerate(categories)}
    chosen = []
    for cat in categories:
        pool = sorted((c["id"] for c in with_action if c["category"] == cat))
        chosen += rng.sample(pool, quota[cat])
    return sorted(chosen)


def score(case: dict, letter: str) -> dict:
    """`letter` is a haiku letter or NO_VOTE. Unparsable replies are wrong in both variants."""
    acceptable = set(action_question(case)["acceptable"])
    chosen = LETTER_TO_EVAL.get(letter)
    lenient = chosen in acceptable or (
        letter in TURN_LETTERS and case["category"] in TURN_OK_CATEGORIES and bool(acceptable & {"stop", "backward", "strafe_left", "strafe_right"})
    )
    return {"eval_action": chosen, "correct": chosen in acceptable, "correct_lenient": lenient}


def done_keys(path: Path) -> set[tuple[str, str]]:
    if not path.exists():
        return set()
    rows = (json.loads(line) for line in path.read_text().splitlines())
    return {(r["model"], r["id"]) for r in rows if not r["error"]}


def run(models: list[str], retries: int = 2) -> None:
    cases = {c["id"]: c for c in map(json.loads, (EVAL_DIR / "manifest.jsonl").read_text().splitlines())}
    ids = json.loads(IDS.read_text()) if IDS.exists() else pick_ids(list(cases.values()))
    IDS.write_text(json.dumps(ids))
    RESULTS.parent.mkdir(parents=True, exist_ok=True)
    for name in models:
        model, endpoint, done = MODELS[name], MODELS[name].endpoint(), done_keys(RESULTS)
        with RESULTS.open("a") as out:
            for case_id in (i for i in ids if (name, i) not in done):
                case = cases[case_id]
                frame = Frame(0, (EVAL_DIR / case["image"]).read_bytes(), 0.0, 0.0)
                for attempt in range(retries + 1):
                    started = time.perf_counter()
                    try:
                        reply, usage = endpoint.text(model.request(case, frame))
                        error = None
                    except Exception as e:
                        reply, usage, error = "", {}, f"{type(e).__name__}: {e}"[:200]
                    latency_ms = round((time.perf_counter() - started) * 1000)
                    if not error:
                        break
                letter = haiku.parse_reply(reply)
                row = {"model": name, "id": case_id, "category": case["category"], "reply": reply[:60], "letter": letter,
                       "acceptable": action_question(case)["acceptable"], "latency_ms": latency_ms, "usage": usage, "error": error,
                       **score(case, letter)}
                out.write(json.dumps(row) + "\n")
                out.flush()


def wilson(k: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if n == 0:
        return 0.0, 0.0
    p = k / n
    centre = (p + z * z / (2 * n)) / (1 + z * z / n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return max(0.0, centre - half), min(1.0, centre + half)


def percentile(values: list[float], q: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(q * len(ordered)))]


def paired(a: list[dict], b: list[dict], key: str = "correct") -> dict:
    """a vs b on shared ids: both right, only a, only b, neither."""
    bmap = {r["id"]: r[key] for r in b}
    pairs = [(r[key], bmap[r["id"]]) for r in a if r["id"] in bmap]
    return {"both": sum(x and y for x, y in pairs), "only_a": sum(x and not y for x, y in pairs),
            "only_b": sum(y and not x for x, y in pairs), "neither": sum(not x and not y for x, y in pairs)}


def report(path: Path = RESULTS) -> dict:
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    by_model = {}
    for r in rows:
        if not r["error"]:
            by_model.setdefault(r["model"], {})[r["id"]] = r  # last good row wins
    out = {}
    for name, got in by_model.items():
        rs = sorted(got.values(), key=lambda r: r["id"])
        usage = lambda k: sum((r["usage"] or {}).get(k, 0) for r in rs)
        entry = {"n": len(rs), "invalid": sum(r["letter"] == haiku.NO_VOTE for r in rs),
                 "latency_p50_ms": round(statistics.median(r["latency_ms"] for r in rs)),
                 "latency_p95_ms": percentile([r["latency_ms"] for r in rs], 0.95),
                 "input_tokens": usage("input_tokens") + usage("cache_read_input_tokens") + usage("cache_creation_input_tokens"), "output_tokens": usage("output_tokens"),
                 "reasoning_tokens": usage("reasoning_tokens")}
        for key in ("correct", "correct_lenient"):
            k = sum(r[key] for r in rs)
            entry[key] = {"k": k, "acc": round(k / len(rs), 3), "wilson": [round(x, 3) for x in wilson(k, len(rs))]}
        entry["by_category"] = {}
        for cat in CATEGORIES:
            c = [r for r in rs if r["category"] == cat]
            k = sum(r["correct"] for r in c)
            entry["by_category"][cat] = {"k": k, "n": len(c), "acc": round(k / len(c), 3) if c else None,
                                         "wilson": [round(x, 2) for x in wilson(k, len(c))],
                                         "lenient_k": sum(r["correct_lenient"] for r in c)}
        out[name] = {**entry, "rows": rs}
    base = out.get("haiku_disabled")
    for name, e in out.items():
        if base and name != "haiku_disabled":
            e["vs_haiku"] = paired(e["rows"], base["rows"])
            e["vs_haiku_lenient"] = paired(e["rows"], base["rows"], "correct_lenient")
    return {name: {k: v for k, v in e.items() if k != "rows"} for name, e in out.items()}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("run", "report"))
    parser.add_argument("--models", nargs="*", default=list(MODELS))
    args = parser.parse_args()
    if args.command == "run":
        run(args.models)
    else:
        print(json.dumps(report(), indent=1))


if __name__ == "__main__":
    main()
