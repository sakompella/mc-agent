#!/usr/bin/env python3
"""Build the combined-control case set: scenes where holding two controls at once is the best short next control.

The set is eval/manifest-combined-v1.jsonl with images in eval/images/combined-v1/. Every label comes from the
scene's geometry through combined_geometry (the rule is in eval/README.md, "Combined-control cases"), never from
a model. Run on the M4 with the stack up, like eval_gen.py.
"""

import argparse
import json
from dataclasses import dataclass
from typing import Callable

from combined_geometry import WALL_TOP, Geometry, best_control, judge
from eval_gen import (
    ACTIONS,
    Rcon,
    ROOT,
    capture,
    control_session,
    question,
    reset_world,
    stage,
    surface_y,
)

SET_NAME = "combined-v1"
MANIFEST = ROOT / "eval" / f"manifest-{SET_NAME}.jsonl"
EDGE = 8.5  # walls and wide steps reach 8 blocks to each side
BLOCKS = [
    "stone",
    "cobblestone",
    "oak_planks",
    "bricks",
    "stone_bricks",
    "spruce_planks",
]

OLD_ACTION = {
    ("forward", "none", "no-jump", "none"): "forward",
    ("forward", "none", "no-jump", "left"): "forward_left",
    ("forward", "none", "no-jump", "right"): "forward_right",
    ("none", "left", "no-jump", "none"): "strafe_left",
    ("none", "right", "no-jump", "none"): "strafe_right",
    ("forward", "none", "jump", "none"): "jump_forward",
    ("back", "none", "no-jump", "none"): "backward",
    ("none", "none", "no-jump", "none"): "stop",
}


def doorway(wall, gap, width, beyond):
    """A wall across the way, `wall` blocks ahead, with an opening `width` wide whose near edge is `gap` blocks to the left."""
    centre = gap + (width - 1) / 2
    boxes = (
        (-EDGE, gap - 0.5, wall - 0.5, wall + 0.5, WALL_TOP),
        (gap + width - 0.5, EDGE, wall - 0.5, wall + 0.5, WALL_TOP),
    )
    return Geometry(boxes, (centre, wall + beyond))


def obstacle(ahead, width, depth, beyond, drift):
    """A block `ahead` blocks in front, covering the line the player faces and `width - 1` blocks to the left of it.
    The target is beyond it and `drift` blocks to the right, where the way is free and the target is in view."""
    box = (-0.5, width - 0.5, ahead - 0.5, ahead + depth - 0.5, WALL_TOP)
    return Geometry((box,), (-drift, ahead + depth + beyond))


def step_beside(width, depth, target_lat, target_fwd):
    """A one-block platform that starts at the player's front left corner. The target is one block past its far edge, at the platform's top height, so the gold floats there over the ground and is reached from the platform."""
    return Geometry(
        ((0.5, width + 0.5, 0.5, depth + 0.5, 1),), (target_lat, target_fwd)
    )


def step_ahead(target_lat, target_fwd):
    """A one-block step right in front of the player, 6 blocks wide and one block deeper than the target, which is on top of it."""
    return Geometry(
        ((target_lat - 3.5, target_lat + 2.5, 0.5, target_fwd + 1.5, 1),),
        (target_lat, target_fwd),
    )


@dataclass(frozen=True)
class Template:
    name: str
    build: Callable[..., Geometry]
    levels: tuple  # arguments of `build` for the near, middle and far scene
    objective: str
    target_base: int  # blocks of step under the target


TEMPLATES = (
    Template(
        "doorway",
        doorway,
        ((2, 1, 2, 1), (4, 2, 3, 2), (5, 2, 2, 1)),
        "Reach the gold blocks on the other side of the wall.",
        0,
    ),
    Template(
        "obstacle",
        obstacle,
        ((2, 2, 1, 3, 3), (2, 3, 2, 2, 3), (2, 2, 2, 4, 4)),
        "Get past the block ahead and reach the gold blocks behind it.",
        0,
    ),
    Template(
        "step_beside",
        step_beside,
        ((3, 3, 2, 4), (3, 4, 2, 5), (4, 4, 3, 5)),
        "Climb onto the platform and reach the gold blocks on top of it.",
        1,
    ),
    Template(
        "step_ahead",
        step_ahead,
        ((1, 4), (2, 5), (2, 6)),
        "Climb onto the platform ahead and reach the gold blocks on top of it.",
        1,
    ),
)
PER_TEMPLATE = 6
# Case k of a template: sides alternate (even k is the feature on the left), k // 2 picks the near, middle or far
# level, and these k are built in the arena (the rest in the natural settings).
ARENA_CASES = {
    "doorway": (0, 3),
    "obstacle": (2,),
    "step_beside": (1, 4),
    "step_ahead": (5,),
}


def cells(low, high):
    """The block cells whose centres lie between two edges."""
    return round(low + 0.5), round(high - 0.5)


def fill(x, y, z, box, block):
    lat0, lat1 = cells(box[0], box[1])
    fwd0, fwd1 = cells(box[2], box[3])
    x0, x1 = sorted((x + lat0, x + lat1))
    return f"fill {x0} {y} {z + fwd0} {x1} {y + round(box[4]) - 1} {z + fwd1} {block}"


def action_question(geometry):
    verdicts = judge(geometry)
    best = best_control(verdicts).control
    acceptable = [v.control for v in verdicts if v.acceptable]
    labelled = question(
        "action",
        "Which next control best makes progress toward the objective?",
        ACTIONS,
        [OLD_ACTION[c] for c in acceptable if c in OLD_ACTION],
        OLD_ACTION.get(best),
    )
    return {
        **labelled,
        "acceptable_tuples": [list(c) for c in acceptable],
        "best_tuple": list(best),
        "jump_needed": best[2] == "jump",
    }


def scene(i, surface=None):
    template = TEMPLATES[i // PER_TEMPLATE]
    k = i % PER_TEMPLATE
    left = k % 2 == 0
    level = k // 2
    arena = k in ARENA_CASES[template.name]
    x, y, z = (
        (3000 + (i % 3) * 100, 180, 3000)
        if arena
        else [(900, 77, 101), (200, 90, -148), (501, 73, 500)][i % 3]
    )
    if surface is not None:
        y = surface
    params = template.levels[level]
    geometry = template.build(*params)
    if not left:
        geometry = geometry.mirrored()
    block = BLOCKS[(i + i // PER_TEMPLATE) % len(BLOCKS)]
    target_lat, target_fwd = geometry.target
    target_cells = sorted({int(target_lat // 1), int(-(-target_lat // 1))})
    commands = [
        *stage(i, x, y, z, arena, half_width=9, depth=14),
        *(fill(x, y, z, box, block) for box in geometry.boxes),
        f"fill {x + target_cells[0]} {y + template.target_base} {z + target_fwd} {x + target_cells[-1]} {y + template.target_base + 1} {z + target_fwd} gold_block",
    ]
    objective = template.objective
    if i % 2:
        objective = "Your goal: " + objective
    hard = k == PER_TEMPLATE - 1
    return {
        "id": f"combined-{i:03}",
        "image": f"images/{SET_NAME}/combined-{i:03}.png",
        "objective": objective,
        "questions": [action_question(geometry)],
        "category": "combined",
        "template": template.name,
        "setting": "arena" if arena else "natural",
        "location": f"{x},{z}",
        "difficulty": "hard" if hard else "standard",
        "split": "hard" if hard else "train",
        "provenance": {
            "seed": i,
            "template": template.name,
            "params": list(params),
            "side": "left" if left else "right",
            "geometry": {
                "boxes": [list(b) for b in geometry.boxes],
                "target": list(geometry.target),
            },
            "commands": commands,
            "pose": {"x": x + 0.5, "y": y, "z": z + 0.5, "yaw": 0, "pitch": 12},
            "arena": [x, y, z],
            "night_vision": True,
            "distance": round(min(box[2] for box in geometry.boxes) + 0.5),
            "menu_kind": False,
        },
        "_menu": False,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--id", help="Regenerate only this case; merge into the manifest"
    )
    parser.add_argument("--template", choices=[t.name for t in TEMPLATES])
    parser.add_argument("--setting", choices=["arena", "natural"])
    parser.add_argument("--settle", type=float, default=4.0)
    args = parser.parse_args()
    existing = (
        {c["id"]: c for c in map(json.loads, MANIFEST.read_text().splitlines())}
        if MANIFEST.exists()
        else {}
    )
    cases = [scene(i) for i in range(PER_TEMPLATE * len(TEMPLATES))]
    if args.template:
        cases = [c for c in cases if c["template"] == args.template]
    if args.setting:
        cases = [c for c in cases if c["setting"] == args.setting]
    if args.id:
        cases = [c for c in cases if c["id"] == args.id]
        if not cases:
            parser.error("Unknown case ID")
    with Rcon() as rcon, control_session() as control:
        try:
            for case in cases:
                if case["setting"] == "natural":
                    x, _, z = case["provenance"]["arena"]
                    case = scene(case["provenance"]["seed"], surface_y(rcon, x, z))
                print(case["id"], flush=True)
                existing[case["id"]] = capture(case, rcon, control, args.settle)
                MANIFEST.write_text(
                    "".join(
                        json.dumps(existing[k], sort_keys=True) + "\n"
                        for k in sorted(existing)
                    )
                )
        finally:
            reset_world(rcon, control)


if __name__ == "__main__":
    main()
