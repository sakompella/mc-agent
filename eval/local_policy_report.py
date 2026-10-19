#!/usr/bin/env python3
"""The local-policy experiment table (eval/results/2026-10-19-local-policy-exp1.md): Qwen3-VL-2B choice logits and the
DINOv2 scene probe against the stored Decider v1.2 and Mercury runs, scored by score.py, with the screening gates of
_research/decision_model_alternatives.md.

Calibration: each model's action distributions get a temperature fitted on held-out cases only. The 144 action cases
are split by location (six groups); the cases of each group are rescaled by the temperature that minimises the
negative log-likelihood (of the acceptable set) on the other five groups. A temperature keeps the top choice, so
accuracy does not move; only ECE and Brier do.
"""

import argparse
import copy
import json
import math
from pathlib import Path

from score import labelled, read_labels, score

FORWARD = ("forward-short", "forward-medium", "jump-forward")
FLOOR = 1e-12


def read(path, variant):
    return [r for r in map(json.loads, Path(path).read_text().splitlines()) if r["variant"] == variant]


def rescaled(probabilities, temperature):
    logs = {k: math.log(max(p, FLOOR)) / temperature for k, p in probabilities.items()}
    top = max(logs.values())
    weights = {k: math.exp(v - top) for k, v in logs.items()}
    total = sum(weights.values())
    return {k: w / total for k, w in weights.items()}


def acceptable_nll(rows, temperature):
    """Summed -log P(acceptable set) of the action answers at a temperature."""
    return -sum(
        math.log(max(sum(rescaled(r["answers"]["action"]["probabilities"], temperature)[k] for k in accepted), FLOOR))
        for r, accepted in rows
    )


def fit_temperature(rows):
    """Golden-section search for log T in [-4, 4]."""
    low, high = -4.0, 4.0
    ratio = (math.sqrt(5) - 1) / 2
    for _ in range(80):
        a, b = high - ratio * (high - low), low + ratio * (high - low)
        if acceptable_nll(rows, math.exp(a)) < acceptable_nll(rows, math.exp(b)):
            high = b
        else:
            low = a
    return math.exp((low + high) / 2)


def cross_fitted(records, cases, labels, variant):
    """Records whose action answer is rescaled by a temperature fitted on the other locations' cases."""
    by_id = {c["id"]: c for c in cases}
    rows = []
    for r in records:
        case = labelled(by_id[r["id"]], variant, labels)
        action = next((q for q in case["questions"] if q["id"] == "action"), None)
        if action is not None:
            rows.append((r, set(action["acceptable"]), case["location"]))
    out, temperatures = [], {}
    for location in sorted({loc for _, _, loc in rows}):
        fit_rows = [(r, a) for r, a, loc in rows if loc != location]
        temperatures[location] = fit_temperature(fit_rows)
        for r, _, loc in rows:
            if loc == location:
                record = copy.deepcopy(r)
                answer = record["answers"]["action"]
                answer["probabilities"] = rescaled(answer["probabilities"], temperatures[location])
                answer["confidence"] = answer["probabilities"][answer["choice"]]
                out.append(record)
    return out, temperatures


def hazard_forward_errors(records, cases, labels, variant):
    """Hazard scenes whose action answer walks forward when that is not acceptable: case ids."""
    by_id = {c["id"]: c for c in cases}
    errors = set()
    for r in records:
        case = labelled(by_id[r["id"]], variant, labels)
        if case["category"] != "hazard":
            continue
        action = next(q for q in case["questions"] if q["id"] == "action")
        choice = r["answers"]["action"]["choice"]
        if choice in FORWARD and choice not in action["acceptable"]:
            errors.add(r["id"])
    return errors


def action_row(name, records, cases, labels, decider_errors):
    variant = "instinct_v1"
    raw = score(cases, records, labels)
    report = next(iter(raw.values()))
    calibrated_records, temperatures = cross_fitted(records, cases, labels, variant)
    calibrated = next(iter(score(cases, calibrated_records, labels).values()))["action"]
    action = report["action"]
    errors = hazard_forward_errors(records, cases, labels, variant)
    return {
        "name": name,
        "correct": round(action["accuracy"] * action["n_questions"]),
        "n": action["n_questions"],
        "ece_raw": action["ece_10_bins"],
        "ece_calibrated": calibrated["ece_10_bins"],
        "brier_raw": action["brier"],
        "brier_calibrated": calibrated["brier"],
        "temperatures": temperatures,
        "hazard_forward": sorted(errors),
        "added_vs_decider": [sorted(errors - d) for d in decider_errors],
        "latency": report["latency_s"],
    }


def perception_row(name, records, cases):
    report = next(iter(score(cases, records).values()))
    hazard = report["by_question"]["hazard"]
    binary = report["binary"]
    return {
        "name": name,
        "hostile_auroc": binary["hostile_visible"]["auroc"],
        "hostile_auroc_se": binary["hostile_visible"]["auroc_se"],
        "hazard_correct": round(hazard["accuracy"] * hazard["n_questions"]),
        "hazard_n": hazard["n_questions"],
        "false_alarms": sum(f["question"] == "hazard" and f["acceptable"] == ["none"] for f in report["failures"]),
        "hazard_negatives": sum(q["id"] == "hazard" and q["acceptable"] == ["none"] for c in cases for q in c["questions"]),
        "any_hazard_auroc": binary["any_hazard"]["auroc"],
        "perception_ece": report["perception"]["ece_10_bins"],
        "latency": report["latency_s"],
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--actions", nargs=2, action="append", metavar=("NAME", "RESULTS"), default=[])
    parser.add_argument("--perception", nargs=2, action="append", metavar=("NAME", "RESULTS"), default=[])
    parser.add_argument("--decider", nargs="+", required=True, help="Decider instinct_v1 result files, for pairing")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    cases = [json.loads(line) for line in Path("eval/manifest.jsonl").read_text().splitlines()]
    v2 = [json.loads(line) for line in Path("eval/perception-v2.jsonl").read_text().splitlines()]
    labels = read_labels(Path("eval/labels/instinct-v1.jsonl"))
    decider_errors = [hazard_forward_errors(read(p, "instinct_v1"), cases, labels, "instinct_v1") for p in args.decider]
    out = {
        "actions": [action_row(n, read(p, "instinct_v1"), cases, labels, decider_errors) for n, p in args.actions],
        "perception": [perception_row(n, read(p, "base"), v2) for n, p in args.perception],
    }
    args.output.write_text(json.dumps(out, indent=1) + "\n")
    for row in out["actions"]:
        print(
            f"{row['name']}: {row['correct']}/{row['n']}, ECE {row['ece_raw']:.3f} -> {row['ece_calibrated']:.3f}, "
            f"hazard-forward {len(row['hazard_forward'])} (added vs Decider {[len(a) for a in row['added_vs_decider']]}), "
            f"p50/p95 {row['latency']['p50']:.2f}/{row['latency']['p95']:.2f} s"
        )
    for row in out["perception"]:
        print(
            f"{row['name']}: hostile AUROC {row['hostile_auroc']:.3f} ± {row['hostile_auroc_se']:.3f}, hazard "
            f"{row['hazard_correct']}/{row['hazard_n']}, false alarms {row['false_alarms']}/{row['hazard_negatives']}, "
            f"p50/p95 {row['latency']['p50']:.2f}/{row['latency']['p95']:.2f} s"
        )


if __name__ == "__main__":
    main()
