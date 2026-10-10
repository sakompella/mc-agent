"""Scores the classify.mjs results and the Haiku vote results on the same 30 eval action cases.

    uv run python experiments/classify/score.py
"""

import json
from collections import Counter
from pathlib import Path

RESULTS = Path(__file__).parent / "results"
THRESHOLDS = (0.5, 0.7, 0.9)
BINS = 5


def tally(votes: list[str]) -> tuple[str, float]:
    """The winning letter and its vote share. Ties go to the first letter in sorted order. A bad reply counts in the denominator."""
    counts = Counter(votes)
    top, n = min(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    return top, n / len(votes)


def expected_calibration_error(pairs: list[tuple[float, bool]]) -> float:
    """Mean gap between confidence and accuracy over BINS equal-width confidence bins, weighted by bin size."""
    weighted_gaps = 0.0
    for b in range(BINS):
        lo, hi = b / BINS, (b + 1) / BINS
        inside = [(c, ok) for c, ok in pairs if lo < c <= hi or (b == 0 and c == 0)]
        if inside:
            confidence = round(sum(c for c, _ in inside) / len(inside), 3)
            accuracy = round(sum(ok for _, ok in inside) / len(inside), 3)
            weighted_gaps += len(inside) * abs(confidence - accuracy)
    return round(weighted_gaps / max(len(pairs), 1), 3)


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
        top, share = tally(r["votes"])
        out.append((share, top in r["acceptable"]))
    return out


def summary(pairs: list[tuple[float, bool]]) -> dict:
    n = len(pairs)
    result = {
        "accuracy": round(sum(ok for _, ok in pairs) / n, 3),
        "mean_confidence": round(sum(c for c, _ in pairs) / n, 3),
        "ece": expected_calibration_error(pairs),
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
