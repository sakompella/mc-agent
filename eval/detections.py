"""Stored detector rows as answers to the eval's perception questions.

A detector row (`<detector>.jsonl`, written by the perception baselines) lists boxes with a class name and a
confidence for one frame. Run at a confidence threshold, a detector emits only the boxes at or above it. Its answers:

- hostile_visible: P(yes) is the top confidence among the boxes of the mapped names (0 when none); the choice is
  yes when there is one.
- hazard: P(choice) is the top confidence among the boxes of that choice's names; P(none) is 1 minus the largest.
  The choice is the class with the largest top confidence, none when no box is left.
- side: the left, center or right third of the frame that holds the centre of the top box of the mapped names,
  none when no box is left. The probabilities are one-hot.

These are scores, not calibrated probabilities. A detector that has no mapped name for a question leaves it
unanswered (action, underwater, wall and menu always). HUD boxes (hotbar, hand, crosshair) are dropped first.
The class-aware NMS of the perception analysers cannot change a top confidence, so it is not repeated here.
"""

import json
from pathlib import Path

THRESHOLDS = (0.1, 0.3, 0.5)
FRAME_WIDTH = 640

# Prompts of the zero-shot detectors: vocabulary 1 (YOLOE-26 and SAM 3.1) and vocabulary 2 (SAM 3.1, written after
# vocabulary 1 failed on lava, zombies and cliffs). The two share no noun that is mapped here. Vocabulary 2 also
# prompts 'husk', 'mob', 'animal', 'pit' and 'lava pool'; no question uses them, so their boxes never count.
OPEN_VOCABULARY = {
    "hostile_visible": ("creeper", "skeleton", "zombie", "spider", "enderman", "monster"),
    "hazard": {
        "lava": ("lava", "orange lava"),
        "water": ("water", "water pool"),
        "cliff": ("cliff", "deep hole"),
    },
    "side": ("gold block", "yellow block"),
}
# RF-DETR's 80 COCO classes name no Minecraft thing. Its analyser's animal-or-person set stands in for a mob, cows
# and sheep included, so it cannot tell hostile from passive. No COCO class stands in for a hazard or for gold.
COCO = {
    "hostile_visible": (
        "person", "bird", "cat", "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe",
    ),
}

# The HUD constants, in_hud and COCO above were copied from the RF-DETR baseline's analyzer (perception/, deleted in
# 2026-10; see git history before 6b00dab) so stored detection rows score the same way.
HUD_REGIONS = ((175.0, 295.0, 460.0, 360.0), (440.0, 250.0, 640.0, 360.0))
CROSSHAIR = (320.0, 180.0)
CROSSHAIR_BOX_MAX = 30.0
CROSSHAIR_CENTRE_TOLERANCE = 14.0


def in_hud(box):
    """True for boxes on the hotbar, the hand, or a crosshair-sized box at screen centre."""
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    on_crosshair = (
        box[2] - box[0] < CROSSHAIR_BOX_MAX
        and box[3] - box[1] < CROSSHAIR_BOX_MAX
        and abs(cx - CROSSHAIR[0]) < CROSSHAIR_CENTRE_TOLERANCE
        and abs(cy - CROSSHAIR[1]) < CROSSHAIR_CENTRE_TOLERANCE
    )
    return on_crosshair or any(x0 <= cx <= x1 and y0 <= cy <= y1 for x0, y0, x1, y1 in HUD_REGIONS)


def mapping_for(detector):
    return COCO if detector.startswith("rfdetr") else OPEN_VOCABULARY


def choice_answer(probabilities, choice):
    others = sorted((k for k in probabilities if k != choice), key=lambda k: -probabilities[k])
    return {"type": "choice", "choice": choice, "probabilities": probabilities, "ranking": [choice, *others]}


def top_confidence(boxes, names):
    return max((b["conf"] for b in boxes if b["name"] in names), default=0.0)


def hostile_answer(boxes, names):
    top = top_confidence(boxes, names)
    return choice_answer({"yes": top, "no": 1 - top}, "yes" if top > 0 else "no")


def hazard_answer(boxes, names_by_choice):
    tops = {choice: top_confidence(boxes, names) for choice, names in names_by_choice.items()}
    best = max(tops, key=tops.get)
    return choice_answer({**tops, "none": 1 - tops[best]}, best if tops[best] > 0 else "none")


def side_answer(boxes, names):
    found = [b for b in boxes if b["name"] in names]
    if not found:
        return choice_answer({"left": 0.0, "center": 0.0, "right": 0.0, "none": 1.0}, "none")
    x0, _, x1, _ = max(found, key=lambda b: b["conf"])["box"]
    x = (x0 + x1) / 2
    side = "left" if x < FRAME_WIDTH / 3 else "right" if x > 2 * FRAME_WIDTH / 3 else "center"
    return choice_answer({k: float(k == side) for k in ("left", "center", "right", "none")}, side)


ANSWER = {"hostile_visible": hostile_answer, "hazard": hazard_answer, "side": side_answer}


def answers_at(row, questions, mapping, threshold):
    boxes = [b for b in row["detections"] if b["conf"] >= threshold and not in_hud(b["box"])]
    return {q["id"]: ANSWER[q["id"]](boxes, mapping[q["id"]]) for q in questions if q["id"] in mapping}


def not_answered(questions, mapping):
    return [q["id"] for q in questions if q["id"] not in mapping]


def read_detector_records(path, cases):
    """One record per case and threshold from `<dir>/<detector>.jsonl`. `<dir>/frames.jsonl` names the eval frames.

    A case takes the row of the eval frame named like its image file (`images/hazard-000.png` is frame `hazard-000`),
    so a case set other than the 168 scenes scores from the same rows. Every case needs a row; other frames are ignored.
    """
    path = Path(path)
    frames = [json.loads(line) for line in (path.parent / "frames.jsonl").read_text().splitlines()]
    eval_ids = {f["frame_id"] for f in frames if f["source"] == "eval"}
    rows = {}
    for line in path.read_text().splitlines():
        row = json.loads(line)
        if row["frame_id"] in eval_ids:
            rows[row["frame_id"]] = row
    frame_of = {case["id"]: Path(case["image"]).stem for case in cases}
    missing = [case_id for case_id, frame in frame_of.items() if frame not in rows]
    if missing:
        raise ValueError(f"{path} has no row of an eval frame for {len(missing)} cases, the first is {missing[0]}")
    mapping = mapping_for(path.stem)
    return [
        {
            "id": case["id"],
            "backend": path.stem,
            "variant": f"@{threshold}",
            "answers": answers_at(rows[frame_of[case["id"]]], case["questions"], mapping, threshold),
            "not_answered": not_answered(case["questions"], mapping),
            "latency_s": rows[frame_of[case["id"]]]["latency_ms"] / 1000,
        }
        for threshold in THRESHOLDS
        for case in cases
    ]
