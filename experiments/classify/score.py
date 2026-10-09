"""Scores the classify.mjs results and the Haiku vote results on the same 30 eval action cases.

    uv run python experiments/classify/score.py
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from agent import haiku, vote_eval  # noqa: E402

RESULTS = Path(__file__).parent / "results"
THRESHOLDS = (0.5, 0.7, 0.9)


def rows(name: str) -> list[dict]:
    return [json.loads(line) for line in (RESULTS / f"{name}.jsonl").read_text().splitlines()]


def pairs_from_classifier(records: list[dict], temperature: str) -> list[tuple[float, bool]]:
    """(top probability, top choice is acceptable) per case."""
    out = []
    for r in records:
        probabilities = r["byTemperature"][temperature]["probabilities"]
        top = max(probabilities, key=probabilities.get)
        out.append((probabilities[top], top in r["acceptable"]))
    return out


def pairs_from_votes(records: list[dict]) -> list[tuple[float, bool]]:
    out = []
    for r in records:
        top, share, _ = haiku.tally(r["votes"])
        out.append((share, top in r["acceptable"]))
    return out


def summary(pairs: list[tuple[float, bool]]) -> dict:
    n = len(pairs)
    result = {
        "accuracy": round(sum(ok for _, ok in pairs) / n, 3),
        "mean_confidence": round(sum(c for c, _ in pairs) / n, 3),
        "ece": vote_eval.calibration(pairs)["ece"],
    }
    for t in THRESHOLDS:
        acted = [ok for c, ok in pairs if c >= t]
        result[f"at>={t}"] = {"coverage": round(len(acted) / n, 2), "accuracy": round(sum(acted) / len(acted), 2) if acted else None}
    return result


def main() -> None:
    votes = rows("haiku-vote5")
    report = {
        "haiku single sample": summary([(1.0, r["votes"][0] in r["acceptable"]) for r in votes]),
        "haiku vote of 5": summary(pairs_from_votes(votes)),
    }
    for name, temperatures in (("qwen3.5-4b-chat-logprobs", ("1", "2", "4")), ("d1-3b-chat-logprobs", ("1", "2", "4")), ("d1-3b-systemone", ("1",))):
        for t in temperatures:
            report[f"{name} T={t}"] = summary(pairs_from_classifier(rows(name), t))
    print(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
