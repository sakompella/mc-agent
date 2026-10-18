#!/usr/bin/env python3
"""Labels for the instinct variants, derived from the manifest's action labels by a fixed mapping.

The manifest is not touched. Each manifest action id maps to the agent ids that do the same thing; an agent
id counts only if the variant offers it. So a case whose only acceptable action was `jump_forward` has an
empty acceptable set under instinct_v0, which has no jump choice, and scores as wrong there.

`--merged` writes the derived labels for instinct_v1_merged, which asks one `forward` option in place of
forward-short and forward-medium: instinct-v1's rows with both ids replaced by `forward`.
"""

import argparse
import json
from pathlib import Path

from adapters import INSTINCT_VARIANTS

AGENT_IDS = {
    "forward": ["forward-short", "forward-medium"],
    "forward_left": ["look-left-small"],
    "forward_right": ["look-right-small"],
    "strafe_left": ["strafe-left-short"],
    "strafe_right": ["strafe-right-short"],
    "jump_forward": ["jump-forward"],
    "backward": ["back-short"],
    "stop": ["stop"],
    "close_menu": ["not-movement"],
}


MERGED_IDS = ("forward-short", "forward-medium")


def label_rows(cases):
    """One row per action case and instinct variant: the acceptable agent ids and the best one (or null)."""
    rows = []
    for case in cases:
        question = next((q for q in case["questions"] if q["id"] == "action"), None)
        if question is None:
            continue
        for variant, choices in INSTINCT_VARIANTS.items():
            acceptable = [i for a in question["acceptable"] for i in AGENT_IDS[a] if i in choices]
            best = [i for i in AGENT_IDS[question.get("best", question["acceptable"][0])] if i in choices]
            rows.append(
                {
                    "id": case["id"],
                    "variant": variant,
                    "acceptable": acceptable,
                    "best": best[0] if best else None,
                }
            )
    return rows


def merge_forward_ids(ids):
    """The ids with forward-short and forward-medium replaced by one `forward`, in first-seen order."""
    return list(dict.fromkeys("forward" if i in MERGED_IDS else i for i in ids))


def merged_label_rows(cases):
    """instinct_v1_merged's rows, derived from instinct_v1's by merge_forward_ids."""
    return [
        {
            "id": row["id"],
            "variant": "instinct_v1_merged",
            "acceptable": merge_forward_ids(row["acceptable"]),
            "best": "forward" if row["best"] in MERGED_IDS else row["best"],
        }
        for row in label_rows(cases)
        if row["variant"] == "instinct_v1"
    ]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, default=Path("eval/manifest.jsonl"))
    parser.add_argument("--merged", action="store_true", help="write the labels for instinct_v1_merged instead")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    cases = list(map(json.loads, args.manifest.read_text().splitlines()))
    rows = merged_label_rows(cases) if args.merged else label_rows(cases)
    output = args.output or Path("eval/labels/instinct-v1-merged.jsonl" if args.merged else "eval/labels/instinct-v1.jsonl")
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text("".join(json.dumps(r) + "\n" for r in rows))


if __name__ == "__main__":
    main()
