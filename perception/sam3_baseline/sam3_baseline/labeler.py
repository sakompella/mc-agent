"""Ground-truth boxes projected into the camera, and how well detections match them.

Truth comes from what the scene builder placed, never from the image:

- eval frames: `summon` and `fill` commands plus the final `tp ClefBot` pose in eval/manifest.jsonl
  (vertical FOV 70, the FOV the offline eval was captured at).
- run frames: the scene rebuilt from the run's family and seed (`liveeval.scene.Scene.from_seed`), the
  server's per-tick player pose nearest the capture, and the run's recorded vertical FOV (70 when absent).

Run frames only have gold and lava rectangles. Mobs exist only in eval scenes. Water has no coordinates
in natural scenes. Occlusion by terrain is not modelled for mobs and lava; arena eval scenes are open, natural
ones are not, so they are reported apart.

liveeval is read from the main checkout (pure Python, imported through MAIN_CHECKOUT on sys.path).
"""

import json
import math
import re
import sys
from dataclasses import dataclass
from pathlib import Path

from sam3_baseline.frames import repo_root

sys.path.insert(0, str(repo_root()))

from liveeval import spatial as P  # noqa: E402
from liveeval import spatial_labels as L  # noqa: E402
from liveeval.scene import FLOOR_Y, Scene  # noqa: E402

W, H, ASPECT = 640, 360, 16 / 9
EYE = 1.62
# width, height in blocks
MOB_SIZE = {
    "creeper": (0.6, 1.7),
    "zombie": (0.6, 1.95),
    "husk": (0.6, 1.95),
    "skeleton": (0.6, 1.99),
    "cow": (0.9, 1.4),
    "sheep": (0.9, 1.3),
    "pig": (0.9, 0.9),
}
NOUN = {"husk": "zombie"}
MIN_VISIBLE = 0.5
MIN_AREA_PX = 16.0
MAX_POSE_STEP, MAX_POSE_TURN = 0.5, 5.0


@dataclass(frozen=True)
class Truth:
    name: str
    box: list[float]
    visible: float  # share of the projected box that lies on screen
    dist: float


def project(
    view: L.View, fov: float, corners: list[tuple[float, float, float]]
) -> tuple[list[float], float, float] | None:
    """Pixel box of a world-space point set, its on-screen share and distance; None if any point is behind the camera."""
    tan_v = math.tan(math.radians(fov / 2))
    yaw, pitch = math.radians(view.yaw), math.radians(view.pitch)
    fwd = (-math.sin(yaw) * math.cos(pitch), -math.sin(pitch), math.cos(yaw) * math.cos(pitch))
    rx, rz = L.right_of(view.yaw)
    right = (rx, 0.0, rz)
    up = (
        right[1] * fwd[2] - right[2] * fwd[1],
        right[2] * fwd[0] - right[0] * fwd[2],
        right[0] * fwd[1] - right[1] * fwd[0],
    )
    eye = (view.x, view.y + EYE, view.z)
    xs, ys = [], []
    for p in corners:
        d = [a - b for a, b in zip(p, eye)]
        depth = sum(a * b for a, b in zip(d, fwd))
        if depth <= 0.1:
            return None
        sx = sum(a * b for a, b in zip(d, right)) / depth / (tan_v * ASPECT)
        sy = sum(a * b for a, b in zip(d, up)) / depth / tan_v
        xs.append((sx + 1) / 2 * W)
        ys.append((1 - (sy + 1) / 2) * H)
    full = [min(xs), min(ys), max(xs), max(ys)]
    clipped = [max(full[0], 0), max(full[1], 0), min(full[2], W), min(full[3], H)]
    area = (full[2] - full[0]) * (full[3] - full[1])
    shown = max(0.0, clipped[2] - clipped[0]) * max(0.0, clipped[3] - clipped[1])
    dist = math.dist(
        eye, (sum(p[0] for p in corners) / len(corners), eye[1], sum(p[2] for p in corners) / len(corners))
    )
    return clipped, (shown / area if area > 0 else 0.0), dist


def box_corners(x0, y0, z0, x1, y1, z1):
    return [(x, y, z) for x in (x0, x1) for y in (y0, y1) for z in (z0, z1)]


def surface_corners(x0, z0, x1, z1, y):
    """A fluid is only seen from above: its surface rectangle, not the block volume below it."""
    return [(x, y, z) for x in (x0, x1) for z in (z0, z1)]


def usable(name: str, box_visible: tuple[list[float], float, float] | None) -> Truth | None:
    if box_visible is None:
        return None
    box, visible, dist = box_visible
    area = (box[2] - box[0]) * (box[3] - box[1])
    if visible < MIN_VISIBLE or area < MIN_AREA_PX:
        return None
    return Truth(name, [round(v, 1) for v in box], round(visible, 2), round(dist, 1))


POSE = re.compile(r"^tp ClefBot (\S+) (\S+) (\S+) (\S+) (\S+)")
SUMMON = re.compile(r"^summon (\w+) (\S+) (\S+) (\S+)")
FILL = re.compile(r"^fill (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) (lava|water|gold_block)\b")
FLUID_TOP = 0.9


def eval_truth(case: dict, fov: float = 70.0) -> list[Truth]:
    commands = case["provenance"]["commands"]
    pose = next((POSE.match(c) for c in reversed(commands) if POSE.match(c)), None)
    if pose is None:
        return []
    x, y, z, yaw, pitch = (float(v) for v in pose.groups())
    view = L.View(x, y, z, yaw, pitch)
    found: list[Truth | None] = []
    for c in commands:
        if m := SUMMON.match(c):
            kind = m.group(1)
            if kind in MOB_SIZE:
                width, height = MOB_SIZE[kind]
                mx, my, mz = (float(v) for v in m.groups()[1:])
                found.append(
                    usable(
                        NOUN.get(kind, kind),
                        project(
                            view,
                            fov,
                            box_corners(
                                mx - width / 2, my, mz - width / 2, mx + width / 2, my + height, mz + width / 2
                            ),
                        ),
                    )
                )
        elif m := FILL.match(c):
            x0, y0, z0, x1, y1, z1 = (int(v) for v in m.groups()[:6])
            xa, xb, za, zb = min(x0, x1), max(x0, x1) + 1, min(z0, z1), max(z0, z1) + 1
            if m.group(7) == "gold_block":
                found.append(usable("gold block", project(view, fov, box_corners(xa, y0, za, xb, y1 + 1.0, zb))))
            else:
                found.append(usable(m.group(7), project(view, fov, surface_corners(xa, za, xb, zb, y1 + FLUID_TOP))))
    return [t for t in found if t]


def run_truth(run_dir: Path, frames: list[dict], player: str = "lamo") -> dict[str, list[Truth]]:
    """Truth per run frame id: gold block and lava pools of the run's scene. Frames with an unsure pose are left out."""
    result = json.loads((run_dir / "result.json").read_text())
    scene = Scene.from_seed(result["family"], result["seed"])
    if scene.digest != result["scene_digest"] or not (run_dir / "server.jsonl").exists():
        return {}
    fov = float(result.get("vertical_fov", 70))
    ticks = P.server_ticks(run_dir, player)
    out: dict[str, list[Truth]] = {}
    for frame in frames:
        pose = P.pose_at(ticks, frame["t_ms"] / 1000)
        if pose is None or pose.step > MAX_POSE_STEP or pose.turn > MAX_POSE_TURN:
            continue
        truths = []
        gold = scene.of("gold")[0].rect
        gy = scene.ground_y
        if L.gold_visibility(scene, pose.view) != "none":
            truths.append(
                usable(
                    "gold block",
                    project(pose.view, fov, box_corners(gold.x0, gy, gold.z0, gold.x1 + 1, gy + 1, gold.z1 + 1)),
                )
            )
        for block in scene.of("lava"):
            r = block.rect
            truths.append(
                usable(
                    "lava",
                    project(pose.view, fov, surface_corners(r.x0, r.z0, r.x1 + 1, r.z1 + 1, FLOOR_Y + FLUID_TOP)),
                )
            )
        out[frame["frame_id"]] = [t for t in truths if t]
    return out
