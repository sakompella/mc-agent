#!/usr/bin/env python3
"""Labels for the instinct variants, derived from the manifest's action labels by a fixed mapping.

The manifest is not touched. Each manifest action id maps to the agent ids that do the same thing; an agent
id counts only if the variant offers it. So a case whose only acceptable action was `jump_forward` has an
empty acceptable set under instinct_v0, which has no jump choice, and scores as wrong there.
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, default=Path("eval/manifest.jsonl"))
    parser.add_argument("--output", type=Path, default=Path("eval/labels/instinct-v1.jsonl"))
    args = parser.parse_args()
    cases = list(map(json.loads, args.manifest.read_text().splitlines()))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text("".join(json.dumps(r) + "\n" for r in label_rows(cases)))


if __name__ == "__main__":
    main()
