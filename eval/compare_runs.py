#!/usr/bin/env python3
"""Per-case agreement between two result groups: same top choice, and mean total-variation distance."""

import argparse
import json
from pathlib import Path


def load(path, group):
    backend, variant = group.split("/")
    return {
        r["id"]: r["answers"]
        for r in map(json.loads, path.read_text().splitlines())
        if r["backend"] == backend and r["variant"] == variant
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--a", type=Path, required=True)
    parser.add_argument("--a-group", required=True, help="backend/variant, e.g. luna_decisions/base")
    parser.add_argument("--b", type=Path, required=True)
    parser.add_argument("--b-group", required=True)
    args = parser.parse_args()
    a, b = load(args.a, args.a_group), load(args.b, args.b_group)
    shared = sorted(set(a) & set(b))
    rows = {"action": [], "perception": []}
    for case_id in shared:
        for qid, answer in a[case_id].items():
            other = b[case_id][qid]
            distance = 0.5 * sum(abs(p - other["probabilities"][c]) for c, p in answer["probabilities"].items())
            rows["action" if qid == "action" else "perception"].append((answer["choice"] == other["choice"], distance))
    print(json.dumps({
        "cases_shared": len(shared),
        "cases_only_a": len(set(a) - set(b)),
        "cases_only_b": len(set(b) - set(a)),
        **{
            kind: {
                "questions": len(items),
                "same_choice": round(sum(same for same, _ in items) / len(items), 3) if items else None,
                "mean_total_variation": round(sum(d for _, d in items) / len(items), 3) if items else None,
            }
            for kind, items in rows.items()
        },
    }))


if __name__ == "__main__":
    main()
