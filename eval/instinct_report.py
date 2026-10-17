#!/usr/bin/env python3
"""Markdown tables for the instinct runs: accuracy, calibration, latency, cost, and where each choice was picked."""

import argparse
import json
from collections import Counter
from pathlib import Path

from score import percentile, read_labels

CATEGORIES = ("obstacle", "hazard", "hostile", "open_path", "target", "ui")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, default=Path("eval/manifest.jsonl"))
    parser.add_argument("--labels", type=Path, default=Path("eval/labels/instinct-v1.jsonl"))
    parser.add_argument("--scores", type=Path, required=True)
    parser.add_argument("--results", type=Path, nargs="+", required=True)
    args = parser.parse_args()
    cases = {c["id"]: c for c in map(json.loads, args.manifest.read_text().splitlines())}
    labels = read_labels(args.labels)
    scores = json.loads(args.scores.read_text())
    groups = {}
    for path in args.results:
        for r in map(json.loads, path.read_text().splitlines()):
            groups.setdefault(f"{r['backend']}/{r['variant']}", []).append(r)
    jump_only = {i for i, row in labels["instinct_v0"].items() if not row["acceptable"]}
    print("| group | action | other 132 | " + " | ".join(CATEGORIES) + " | ECE | mean conf | p50 / p95 ms | USD |")
    print("|---|---|---|" + "---|" * (len(CATEGORIES) + 3))
    picks = {}
    for name, records in groups.items():
        report = scores[name]
        by_category = report["action_by_category"]
        action = [(r, r["answers"]["action"]["choice"]) for r in records if "action" in r["answers"]]
        variant = name.split("/")[1]
        accepted = {
            r["id"]: set(labels[variant][r["id"]]["acceptable"]) if variant in labels else set(next(q for q in cases[r["id"]]["questions"] if q["id"] == "action")["acceptable"])
            for r, _ in action
        }
        others = [choice in accepted[r["id"]] for r, choice in action if r["id"] not in jump_only]
        latencies = [r["latency_s"] * 1000 for r in records]
        cost = sum(r["usage"].get("cost") or 0 for r in records)
        print(
            f"| {name} | {100 * report['action']['accuracy']:.1f} | {100 * sum(others) / len(others):.1f} | "
            + " | ".join(f"{100 * by_category[c]['accuracy']:.1f}" for c in CATEGORIES)
            + f" | {report['action']['ece_10_bins']:.3f} | {report['action']['mean_confidence']:.3f}"
            f" | {percentile(latencies, 0.5):.0f} / {percentile(latencies, 0.95):.0f} | {cost:.4f} |"
        )
        picks[name] = [(r["id"], cases[r["id"]]["category"], choice, choice in accepted[r["id"]]) for r, choice in action]
    for choice in ("jump_forward", "jump-forward", "ask-main", "not-movement", "close_menu"):
        print(f"\n{choice} picked top-1 (accepted / not accepted), by category")
        for name, rows in picks.items():
            counts = Counter((category, ok) for _, category, c, ok in rows if c == choice)
            if counts:
                cells = {c: (counts[c, True], counts[c, False]) for c in CATEGORIES if counts[c, True] + counts[c, False]}
                print(f"- {name}: {sum(counts.values())} = " + ", ".join(f"{c} {a}/{b}" for c, (a, b) in cells.items()))
    print("\nTop-1 choices over the 12 step cases (jump-only under the eval labels)")
    for name, rows in picks.items():
        print(f"- {name}: " + ", ".join(f"{c} {n}" for c, n in Counter(c for i, _, c, _ in rows if i in jump_only).most_common()))


if __name__ == "__main__":
    main()
