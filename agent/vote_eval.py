"""Offline check of voting: Haiku answers the eval's action question N times per image. Compares one sample with the vote share.

    uv run --with httpx python -m agent.vote_eval --samples 5
"""

from __future__ import annotations

import argparse
import json
import random
import string
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from agent import haiku
from agent.sonnet import Endpoint, api_key, image_block

EVAL_DIR = Path(__file__).resolve().parent.parent / "eval"
PER_CATEGORY = 5
BINS = 5


def action_question(case: dict) -> dict:
    return next(q for q in case["questions"] if q["id"] == "action")


def sample_cases(cases: list[dict], per_category: int = PER_CATEGORY, seed: int = 0) -> list[dict]:
    """The same small, category-balanced sample every run."""
    rng = random.Random(seed)
    with_action = [c for c in cases if any(q["id"] == "action" for q in c["questions"])]
    chosen = []
    for category in sorted({c["category"] for c in with_action}):
        pool = sorted((c for c in with_action if c["category"] == category), key=lambda c: c["id"])
        chosen += rng.sample(pool, per_category)
    return chosen


def prompt(case: dict) -> tuple[str, dict[str, str]]:
    """Lettered choices A, B, C... in the eval's fixed order. Returns the text and letter -> choice id."""
    question = action_question(case)
    letters = dict(zip(string.ascii_uppercase, (c["id"] for c in question["choices"])))
    lines = [f"{letter}) {c['description']}" for letter, c in zip(letters, question["choices"])]
    text = f"Objective: {case['objective']}\n{question['text']}\n" + "\n".join(lines) + "\nReply with one letter."
    return text, letters


def ask(endpoint: Endpoint, case: dict, samples: int) -> list[str]:
    """N parallel samples, as choice ids. A reply that is not a listed letter is "?"."""
    text, letters = prompt(case)
    image = (EVAL_DIR / case["image"]).read_bytes()
    request = {
        "model": haiku.HAIKU_MODEL,
        "max_tokens": 4,
        "system": "You choose the next control for a Minecraft player from a first-person screenshot. Reply with exactly one letter and nothing else.",
        "thinking": {"type": "disabled"},
        "messages": [{"role": "user", "content": [image_block(image), {"type": "text", "text": text}]}],
    }
    with ThreadPoolExecutor(samples) as pool:
        replies = list(pool.map(lambda _: endpoint.text(request)[0], range(samples)))
    return [letters.get(r.strip().strip("*`\"'.").upper(), haiku.NO_VOTE) for r in replies]


def calibration(pairs: list[tuple[float, bool]], bins: int = BINS) -> dict:
    """Expected calibration error and a reliability table over (confidence, correct) pairs. Confidence is in [0.2, 1] here."""
    table = []
    for b in range(bins):
        lo, hi = b / bins, (b + 1) / bins
        inside = [(c, ok) for c, ok in pairs if lo < c <= hi or (b == 0 and c == 0)]
        if inside:
            table.append({"bin": f"{lo:.1f}-{hi:.1f}", "n": len(inside), "confidence": round(sum(c for c, _ in inside) / len(inside), 3),
                          "accuracy": round(sum(ok for _, ok in inside) / len(inside), 3)})
    ece = sum(row["n"] * abs(row["confidence"] - row["accuracy"]) for row in table) / max(len(pairs), 1)
    return {"ece": round(ece, 3), "table": table}


def summarize(records: list[dict], thresholds=(0.6, 0.8, 1.0)) -> dict:
    """Each record has `votes` (choice ids) and `acceptable`. Single sample = the first vote."""
    def ok(choice: str, record: dict) -> bool:
        return choice in record["acceptable"]

    pairs = []
    for r in records:
        top, share, _ = haiku.tally(r["votes"])
        pairs.append((share, ok(top, r)))
    result = {
        "cases": len(records),
        "single_sample_accuracy": round(sum(ok(r["votes"][0], r) for r in records) / len(records), 3),
        "vote_accuracy": round(sum(correct for _, correct in pairs) / len(records), 3),
        "calibration": calibration(pairs),
        "by_threshold": {},
    }
    for t in thresholds:
        acted = [(s, c) for s, c in pairs if s >= t]
        result["by_threshold"][str(t)] = {
            "coverage": round(len(acted) / len(records), 3),
            "accuracy_when_acting": round(sum(c for _, c in acted) / len(acted), 3) if acted else None,
        }
    return result


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--samples", type=int, default=5)
    parser.add_argument("--out", type=Path, default=Path("logs/agent/vote_eval.jsonl"))
    args = parser.parse_args()
    cases = [json.loads(line) for line in (EVAL_DIR / "manifest.jsonl").read_text().splitlines()]
    endpoint = Endpoint(api_key())
    records = []
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w") as out:
        for case in sample_cases(cases):
            record = {"id": case["id"], "category": case["category"], "acceptable": action_question(case)["acceptable"],
                      "votes": ask(endpoint, case, args.samples)}
            records.append(record)
            out.write(json.dumps(record) + "\n")
    print(json.dumps(summarize(records), indent=1))


if __name__ == "__main__":
    main()
