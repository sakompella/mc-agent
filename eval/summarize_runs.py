#!/usr/bin/env python3
"""Print the DECISION_MODELS.md comparison rows for scored runs: accuracy, calibration, latency, tokens, cost."""

import argparse
import json
import statistics
from pathlib import Path

from score import percentile

# USD per million input and output tokens, list price. Used only when a record carries no `cost`.
PRICES = {
    "pplx": (0.02, 0.0),
    "jev": (0.042, 0.0),
    "haiku": (0.10, 0.50),
    # Plain gpt-6-luna list price (openrouter.ai/openai/gpt-6-luna).
    "luna_emulated": (0.10, 0.50),
}


def usd(record):
    usage = record.get("usage", {})
    if usage.get("cost") is not None:
        return usage["cost"]
    input_price, output_price = PRICES[record["backend"]]
    return (usage.get("input_tokens", 0) * input_price + usage.get("output_tokens", 0) * output_price) / 1e6


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--scores", type=Path, default=Path("eval/scores.json"))
    parser.add_argument("--results", type=Path, nargs="+", required=True)
    args = parser.parse_args()
    scores = json.loads(args.scores.read_text())
    groups = {}
    for path in args.results:
        for record in map(json.loads, path.read_text().splitlines()):
            groups.setdefault(f"{record['backend']}/{record['variant']}", []).append(record)
    for name, records in groups.items():
        report = scores[name]
        action, by_category = report["action"], report["action_by_category"]
        latencies_ms = [r["latency_s"] * 1000 for r in records]
        print(
            json.dumps(
                {
                    "group": name,
                    "n_cases": len(records),
                    "action": round(100 * action["accuracy"], 1),
                    "perception": round(100 * report["perception"]["accuracy"], 1),
                    **{c: round(100 * by_category[c]["accuracy"], 1) for c in sorted(by_category)},
                    "action_ece": round(action["ece_10_bins"], 3),
                    "action_mean_confidence": round(action["mean_confidence"], 3),
                    "latency_ms_p50_p95_p99": [round(percentile(latencies_ms, f)) for f in (0.5, 0.95, 0.99)],
                    "mean_input_tokens": round(statistics.mean(r["usage"].get("input_tokens", 0) for r in records)),
                    "usd_total": round(sum(usd(r) for r in records), 6),
                    "usd_per_1000": round(1000 * statistics.mean(usd(r) for r in records), 4),
                    "resolved_models": sorted({str(r["usage"].get("resolved_model")) for r in records}),
                }
            )
        )


if __name__ == "__main__":
    main()
