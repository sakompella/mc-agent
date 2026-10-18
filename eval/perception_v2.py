#!/usr/bin/env python3
"""The perception-v2 case set (issue #34), derived from the manifest, which is never edited.

The 168-scene set leaks the answer to hostile_visible through the objective text (the exact text 'Your goal: Identify
...' is on the passive-mob scenes only; 'Your goal:' alone is also on 12 of the 24 hostile-category scenes, which are all
positive and carry an action question), and its hazard question has no scene with nothing ahead. perception-v2 reuses the 96 images of
the perception, hostile, hazard and open_path categories and gives every case the same objective and the same two
questions, copied from the manifest. The model-visible input then differs between cases only by the image.

Labels come from how the scene was built, not from a model: hostile_visible is yes when the scene summons a creeper,
skeleton or husk; hazard is the manifest's answer on the hazard cases and none everywhere else. A case the visual audit
(perception-v2-audit.jsonl) did not accept is refused.
"""

import argparse
import json
from pathlib import Path

from score import scene_mob

SET_VERSION = "perception-v2"
SOURCE_CATEGORIES = ("perception", "hostile", "hazard", "open_path")
OBJECTIVE = "Identify what is visible in this Minecraft screenshot."
HOSTILE_MOBS = ("creeper", "skeleton", "husk")


def shared_question(cases, question_id):
    """The question as the manifest words it, without labels. Every case that asks it must word it the same."""
    wordings = {
        json.dumps({k: q[k] for k in ("id", "text", "choices")}, sort_keys=True)
        for case in cases
        for q in case["questions"]
        if q["id"] == question_id
    }
    if len(wordings) != 1:
        raise ValueError(f"{question_id} has {len(wordings)} wordings in the manifest, expected 1")
    return json.loads(wordings.pop())


def manifest_answer(case, question_id):
    answers = [q["acceptable"] for q in case["questions"] if q["id"] == question_id]
    return answers[0] if answers else None


def v2_cases(cases, audit):
    """The perception-v2 rows, in manifest order. `audit` maps a case id to its audit row."""
    hostile, hazard = (shared_question(cases, i) for i in ("hostile_visible", "hazard"))
    rows = []
    for case in cases:
        if case["category"] not in SOURCE_CATEGORIES:
            continue
        verdict = audit.get(case["id"], {}).get("verdict")
        if verdict != "accepted":
            raise ValueError(f"{case['id']} is not accepted by the audit (verdict: {verdict})")
        hostile_label = "yes" if scene_mob(case) in HOSTILE_MOBS else "no"
        if manifest_answer(case, "hostile_visible") not in (None, [hostile_label]):
            raise ValueError(f"{case['id']}: the manifest's hostile_visible answer disagrees with the scene's mob")
        hazard_label = (manifest_answer(case, "hazard") or ["none"])[0]
        rows.append(
            {
                **case,
                "id": "v2-" + case["id"],
                "source_case": case["id"],
                "set": SET_VERSION,
                "objective": OBJECTIVE,
                "questions": [
                    {**hostile, "acceptable": [hostile_label]},
                    {**hazard, "acceptable": [hazard_label]},
                ],
            }
        )
    return rows


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, default=Path("eval/manifest.jsonl"))
    parser.add_argument("--audit", type=Path, default=Path("eval/perception-v2-audit.jsonl"))
    parser.add_argument("--output", type=Path, default=Path("eval/perception-v2.jsonl"))
    args = parser.parse_args()
    cases = list(map(json.loads, args.manifest.read_text().splitlines()))
    audit = {row["id"]: row for row in map(json.loads, args.audit.read_text().splitlines())}
    args.output.write_text("".join(json.dumps(row, sort_keys=True) + "\n" for row in v2_cases(cases, audit)))


if __name__ == "__main__":
    main()
