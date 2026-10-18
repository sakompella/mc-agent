#!/usr/bin/env python3
"""Labels for the instinct variants, derived from the manifest's action labels by a fixed mapping.

The manifest is not touched. Each manifest action id maps to the agent ids that do the same thing; an agent
id counts only if the variant offers it. So a case whose only acceptable action was `jump_forward` has an
empty acceptable set under instinct_v0, which has no jump choice, and scores as wrong there.

`--merged` writes the derived labels for instinct_v1_merged, which asks one `forward` option in place of
forward-short and forward-medium: instinct-v1's rows with both ids replaced by `forward`.

`--axes` writes the labels for instinct_axes (eval/results/2026-10-18-instinct-axes.md), which asks one question
per control axis. An action there is a tuple (walk, strafe, jump, turn), or ("handback", id). Each manifest action id
maps to the tuples it accepts (ACTION_TUPLES); an action question with an `acceptable_tuples` field is read as it is, which is
how a case set built for combined controls states its labels (eval/manifest-combined-v1.jsonl). A row holds the tuples and, per axis, the values the
tuples take (null for a movement axis where only a hand-back is acceptable). Flat answers map to tuples too
(FLAT_TUPLES), so the flat instinct runs are scored the same way.
"""

import argparse
import json
from pathlib import Path

from adapters import AXIS_QUESTIONS, INSTINCT_VARIANTS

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


AXES = tuple(AXIS_QUESTIONS)
MOVEMENT_AXES = AXES[:4]
# The value of an axis that does nothing.
NEUTRAL = {"walk": "none", "strafe": "none", "jump": "no-jump", "turn": "none", "handback": "none"}
HAND_BACKS = ("not-movement", "ask-main")


def move(walk="none", strafe="none", jump="no-jump", turn="none"):
    return (walk, strafe, jump, turn)


def hand_back(choice):
    return ("handback", choice)


# What each manifest action id accepts, as (walk, strafe, jump, turn). forward_left and forward_right are "move forward
# while turning the view": a walk with a turn, or the turn alone (instinct_labels.AGENT_IDS has the turn alone).
ACTION_TUPLES = {
    "forward": [move("forward")],
    "forward_left": [move("forward", turn="left"), move(turn="left")],
    "forward_right": [move("forward", turn="right"), move(turn="right")],
    "strafe_left": [move(strafe="left")],
    "strafe_right": [move(strafe="right")],
    "jump_forward": [move("forward", jump="jump")],
    "backward": [move("back")],
    "stop": [move()],
    "close_menu": [hand_back("not-movement")],
}

# Each instinct_v1 choice as a combined action. Both forward choices are the same drive.
FLAT_TUPLES = {
    "forward-short": move("forward"),
    "forward-medium": move("forward"),
    "jump-forward": move("forward", jump="jump"),
    "back-short": move("back"),
    "strafe-left-short": move(strafe="left"),
    "strafe-right-short": move(strafe="right"),
    "look-left-small": move(turn="left"),
    "look-right-small": move(turn="right"),
    "stop": move(),
    "not-movement": hand_back("not-movement"),
    "ask-main": hand_back("ask-main"),
}


def parse_tuple(row):
    """A combined action from its JSON list: four axis values, or ["handback", id]. Anything else is an error."""
    action = tuple(row)
    if action[:1] == ("handback",):
        if len(action) != 2 or action[1] not in HAND_BACKS:
            raise ValueError(f"not a hand-back: {row!r}")
        return action
    if len(action) != len(MOVEMENT_AXES) or any(v not in AXIS_QUESTIONS[axis][1] for axis, v in zip(MOVEMENT_AXES, action)):
        raise ValueError(f"not an action tuple (walk, strafe, jump, turn): {row!r}")
    return action


def acceptable_tuples(case):
    """The combined actions a case accepts, or None when it has no action question. An action question with an
    `acceptable_tuples` field (the combined-v1 cases) is read as it is; otherwise the old action ids map to tuples."""
    question = next((q for q in case["questions"] if q["id"] == "action"), None)
    if question is None:
        return None
    if "acceptable_tuples" in question:
        return list(dict.fromkeys(map(parse_tuple, question["acceptable_tuples"])))
    return list(dict.fromkeys(t for a in question["acceptable"] for t in ACTION_TUPLES[a]))


def axis_values(tuples):
    """Per axis, the values the acceptable tuples take, in option order. A movement axis is None when every tuple is a
    hand-back. The hand-back axis is `none` for a movement tuple and the id for a hand-back."""
    moves = [t for t in tuples if t[0] != "handback"]
    values = {
        axis: None if not moves else [v for v in AXIS_QUESTIONS[axis][1] if any(t[n] == v for t in moves)]
        for n, axis in enumerate(MOVEMENT_AXES)
    }
    seen = {NEUTRAL["handback"] if t[0] != "handback" else t[1] for t in tuples}
    values["handback"] = [v for v in AXIS_QUESTIONS["handback"][1] if v in seen]
    return values


def axes_label_rows(cases):
    """One row per case with acceptable combined actions: the tuples (JSON lists) and the values per axis."""
    rows = []
    for case in cases:
        tuples = acceptable_tuples(case)
        if tuples is not None:
            rows.append(
                {"id": case["id"], "variant": "instinct_axes", "acceptable": [list(t) for t in tuples], "axes": axis_values(tuples)}
            )
    return rows


def read_axes_labels(path):
    """{case id: (tuples, axis values)} from an axes labels file, with the tuples parsed."""
    rows = map(json.loads, Path(path).read_text().splitlines())
    return {r["id"]: ([parse_tuple(t) for t in r["acceptable"]], r["axes"]) for r in rows}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, default=Path("eval/manifest.jsonl"))
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--merged", action="store_true", help="write the labels for instinct_v1_merged instead")
    group.add_argument("--axes", action="store_true", help="write the labels for instinct_axes instead")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    cases = list(map(json.loads, args.manifest.read_text().splitlines()))
    rows = merged_label_rows(cases) if args.merged else axes_label_rows(cases) if args.axes else label_rows(cases)
    default_output = "instinct-v1-merged" if args.merged else "instinct-axes" if args.axes else "instinct-v1"
    output = args.output or Path(f"eval/labels/{default_output}.jsonl")
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text("".join(json.dumps(r) + "\n" for r in rows))


if __name__ == "__main__":
    main()
