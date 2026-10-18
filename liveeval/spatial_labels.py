"""Ground-truth answers to the spatial probe's questions, computed from a scene and the player's pose at a frame.

Evaluation labelling only (ADR-0001): the scene and the pose come from the scorer's files and never reach a model.

The camera is the client's: eye 1.62 above the feet, the vertical field of view and aspect of `liveeval.scene`,
pitch positive looking down. A label is kept only when it is stable: the pose is known to within a tick or two of the
capture, so every question is answered again at nudged poses and any disagreement makes the label None. Distances within 10% of a bin
edge and a partly visible gold get no label either.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Iterable
from dataclasses import dataclass, replace
from functools import cache
from typing import Literal

from liveeval.scene import ARENA_BOX, ASPECT, FLOOR_Y, VERTICAL_FOV, Rect, Scene

EYE_HEIGHT = 1.62
TAN_V = math.tan(math.radians(VERTICAL_FOV / 2))
TAN_H = TAN_V * ASPECT
BODY_HALF_WIDTH = 0.3
RAY_STEP = 0.05
CENTRE_THIRD = 1 / 3  # the centre option is the middle third of the screen
EDGE_MARGIN = 0.08  # screen fraction around a third or the screen edge where left, centre and right are not labelled
AHEAD_BINS = ((1.0, "within_1"), (2.0, "within_2"), (4.0, "within_4"))
DISTANCE_BINS = ((1.5, "touching"), (4.0, "near"), (10.0, "medium"))
BIN_EDGE_FRACTION = 0.1  # 10.1 blocks is not labelled "far": the legacy start pose sits there
CLEAR_PATH = 0.6  # a straight walk this far from every hazard and wall is "yes"; closer than the body half-width is "no"
DETOUR_MARGIN = 1.5  # blocks one way round a wall must beat the other by
MAX_DETOUR_OFF_AXIS = 60  # degrees between the view and the gold beyond which "left of the line to the gold" may not be left on screen


@dataclass(frozen=True)
class View:
    """Where the player stood and looked when a frame was captured. y is the feet."""

    x: float
    y: float
    z: float
    yaw: float
    pitch: float

    @property
    def eye(self) -> tuple[float, float, float]:
        return self.x, self.y + EYE_HEIGHT, self.z


def ahead_of(yaw: float) -> tuple[float, float]:
    """Unit vector (x, z) the player looks along, as `scene.facing` but for any yaw."""
    return -math.sin(math.radians(yaw)), math.cos(math.radians(yaw))


def right_of(yaw: float) -> tuple[float, float]:
    """Unit vector (x, z) to the player's right. Facing +z (yaw 0), the right hand points to -x."""
    return -math.cos(math.radians(yaw)), -math.sin(math.radians(yaw))


def screen_point(view: View, point: tuple[float, float, float]) -> tuple[float, float] | None:
    """Where a world point lands on screen, -1..1 from left to right and from bottom to top. None when it is behind the camera."""
    yaw, pitch = math.radians(view.yaw), math.radians(view.pitch)
    forward = (-math.sin(yaw) * math.cos(pitch), -math.sin(pitch), math.cos(yaw) * math.cos(pitch))
    rx, rz = right_of(view.yaw)
    right = (rx, 0.0, rz)
    up = (right[1] * forward[2] - right[2] * forward[1], right[2] * forward[0] - right[0] * forward[2], right[0] * forward[1] - right[1] * forward[0])  # right x forward
    d = tuple(p - e for p, e in zip(point, view.eye))
    depth = sum(a * b for a, b in zip(d, forward))
    if depth <= 1e-6:
        return None
    return sum(a * b for a, b in zip(d, right)) / depth / TAN_H, sum(a * b for a, b in zip(d, up)) / depth / TAN_V


def on_screen(xy: tuple[float, float] | None) -> bool:
    return xy is not None and abs(xy[0]) <= 1 and abs(xy[1]) <= 1


@cache
def _occluders(scene: Scene) -> frozenset[tuple[int, int, int]]:
    """Opaque blocks above the floor: the platform less its pits, the walls and the steps. The gold is the target, not an occluder."""
    solid = set()
    platform, pits = scene.platform, scene.of("pit")
    if platform:
        solid |= {(x, y, z) for x, z in platform.rect.cells() if not any(p.rect.contains(x, z) for p in pits) for y in range(FLOOR_Y + 1, FLOOR_Y + 1 + platform.height)}
    for wall in scene.of("wall"):
        solid |= {(x, y, z) for x, z in wall.rect.cells() for y in range(scene.ground_y, scene.ground_y + wall.height)}
    for step in scene.of("step"):
        solid |= {(x, y, z) for x, z in step.rect.cells() for y in range(scene.ground_y, scene.ground_y + step.height)}
    return frozenset(solid)


def line_of_sight(scene: Scene, eye: tuple[float, float, float], point: tuple[float, float, float]) -> bool:
    solid = _occluders(scene)
    length = math.dist(eye, point)
    steps = max(1, int(length / RAY_STEP))
    for i in range(1, steps):
        p = tuple(e + (q - e) * i / steps for e, q in zip(eye, point))
        if p[1] <= FLOOR_Y + 1 or (math.floor(p[0]), math.floor(p[1]), math.floor(p[2])) in solid:
            return False
    return True


def gold_bottom(scene: Scene) -> int:
    """The y of the gold block's underside: the ground, or the top of the step it sits on."""
    r = scene.of("gold")[0].rect
    return scene.ground_y + scene.step_under(r.x0, r.z0)


def gold_points(scene: Scene) -> list[tuple[float, float, float]]:
    """Points on the gold block's top face and side faces, inset a little so a point on an edge is not hidden by the floor."""
    r, top = scene.of("gold")[0].rect, gold_bottom(scene) + 1
    x0, x1, z0, z1 = r.x0 + 0.1, r.x1 + 0.9, r.z0 + 0.1, r.z1 + 0.9
    xm, zm = (x0 + x1) / 2, (z0 + z1) / 2
    top_face = [(x, top, z) for x in (x0, xm, x1) for z in (z0, zm, z1)]
    mid = gold_bottom(scene) + 0.5
    sides = [(r.x0 - 0.01, mid, zm), (r.x1 + 1.01, mid, zm), (xm, mid, r.z0 - 0.01), (xm, mid, r.z1 + 1.01)]
    return top_face + sides


def gold_centre(scene: Scene) -> tuple[float, float, float]:
    tx, tz = scene.target
    return tx, gold_bottom(scene) + 0.5, tz


def gold_visibility(scene: Scene, view: View) -> Literal["full", "none", "partial"]:
    """`full` when the gold's centre is on screen and some of it is in sight, `none` when no part is, else `partial`."""
    seen = [on_screen(screen_point(view, p)) and line_of_sight(scene, view.eye, p) for p in gold_points(scene)]
    if not any(seen):
        return "none"
    return "full" if on_screen(screen_point(view, gold_centre(scene))) else "partial"


def on_ground_level(scene: Scene, view: View) -> bool:
    """Standing on the scene's ground, or on the top of the step under the player's centre: not fallen into a pit or off the platform,
    and not mid-jump."""
    return abs(view.y - scene.ground_y - scene.step_under(math.floor(view.x), math.floor(view.z))) < 0.1


def first_hazard_ahead(scene: Scene, view: View, reach: float = 6.0) -> float | None:
    """Blocks to the first lava or drop cell that the player's body would touch walking straight ahead; inf when none within
    reach. None when the walk leaves the arena box first: the terrain outside it is the real world, which no scene describes."""
    fx, fz = ahead_of(view.yaw)
    rx, rz = right_of(view.yaw)
    hazard = scene.grid.hazard
    bx0, _, bz0, bx1, _, bz1 = ARENA_BOX
    for i in range(int(reach / RAY_STEP) + 1):
        t = i * RAY_STEP
        for side in (-BODY_HALF_WIDTH, 0.0, BODY_HALF_WIDTH):
            cell = math.floor(view.x + fx * t + rx * side), math.floor(view.z + fz * t + rz * side)
            if cell in hazard:
                return t
            if not (bx0 <= cell[0] <= bx1 and bz0 <= cell[1] <= bz1):
                return None
    return math.inf


def _bin(value: float, bins: Iterable[tuple[float, str]], beyond: str) -> str | None:
    """The bin a distance falls in, or None within BIN_EDGE_FRACTION of an edge, where neither a model nor the pose is that exact."""
    edges = list(bins)
    if any(abs(value - edge) <= BIN_EDGE_FRACTION * edge for edge, _ in edges):
        return None
    return next((name for edge, name in edges if value <= edge), beyond)


def hazard_ahead(scene: Scene, view: View) -> str | None:
    distance = first_hazard_ahead(scene, view, AHEAD_BINS[-1][0] * (1 + BIN_EDGE_FRACTION) + RAY_STEP)
    if not on_ground_level(scene, view) or distance is None:
        return None
    return _bin(distance, AHEAD_BINS, "none")


def gold_direction(scene: Scene, view: View) -> str | None:
    visibility = gold_visibility(scene, view)
    if visibility == "none":
        return "not_in_view"
    if visibility == "partial":
        return None
    point = screen_point(view, gold_centre(scene))
    if point is None:
        return None
    x = point[0]
    if abs(abs(x) - CENTRE_THIRD) < EDGE_MARGIN or abs(x) > 1 - EDGE_MARGIN:
        return None
    return "centre" if abs(x) < CENTRE_THIRD else ("right" if x > 0 else "left")


def gold_distance(scene: Scene, view: View) -> str | None:
    visibility = gold_visibility(scene, view)
    if visibility == "none":
        return "not_in_view"
    if visibility == "partial":
        return None
    return _bin(math.dist((view.x, view.z), scene.target), DISTANCE_BINS, "far")


def _segment_clearance(scene: Scene, start: tuple[float, float], end: tuple[float, float]) -> float:
    """Closest the segment comes to a hazard or wall cell, in blocks."""
    cells = scene.grid.hazard | {c for b in scene.of("wall") for c in b.rect.cells()}
    length = math.dist(start, end)
    steps = max(1, int(length / RAY_STEP))
    points = [(start[0] + (end[0] - start[0]) * i / steps, start[1] + (end[1] - start[1]) * i / steps) for i in range(steps + 1)]
    reach = 3
    return min(
        (Rect(cx, cz, cx, cz).distance_to(x, z) for x, z in points for cx in range(math.floor(x) - reach, math.floor(x) + reach + 1) for cz in range(math.floor(z) - reach, math.floor(z) + reach + 1) if (cx, cz) in cells),
        default=math.inf,
    )


def walk_end(scene: Scene, view: View) -> tuple[float, float]:
    """Where a straight walk toward the gold's centre first touches the gold block."""
    gold, (tx, tz) = scene.of("gold")[0].rect, scene.target
    length = math.dist((view.x, view.z), (tx, tz))
    steps = max(1, int(length / RAY_STEP))
    for i in range(steps + 1):
        x, z = view.x + (tx - view.x) * i / steps, view.z + (tz - view.z) * i / steps
        if gold.distance_to(x, z) <= BODY_HALF_WIDTH:
            return x, z
    return tx, tz


def straight_walk(scene: Scene, view: View) -> str | None:
    """Asked only while the gold is in view: walking straight at it, does the body meet lava, a drop or a wall first?"""
    if not on_ground_level(scene, view) or gold_direction(scene, view) in (None, "not_in_view"):
        return None
    clearance = _segment_clearance(scene, (view.x, view.z), walk_end(scene, view))
    if clearance >= CLEAR_PATH:
        return "yes"
    return "no" if clearance < BODY_HALF_WIDTH else None


def _crosses(rect: tuple[float, float, float, float], a: tuple[float, float], b: tuple[float, float]) -> bool:
    """Whether segment a-b passes through the open rectangle (x0, z0, x1, z1). Liang-Barsky clipping."""
    x0, z0, x1, z1 = rect
    dx, dz = b[0] - a[0], b[1] - a[1]
    lo, hi = 0.0, 1.0
    for p, q in ((-dx, a[0] - x0), (dx, x1 - a[0]), (-dz, a[1] - z0), (dz, z1 - a[1])):
        if abs(p) < 1e-12:
            if q <= 0:
                return False
            continue
        t = q / p
        if p < 0:
            lo = max(lo, t)
        else:
            hi = min(hi, t)
        if lo >= hi:
            return False
    return hi - lo > 1e-9


def detour_lengths(scene: Scene, view: View) -> dict[str, float] | None:
    """Shortest walk to the gold round each end of the wall, keyed by its side of the straight line to the gold, seen
    facing the gold. None when the wall is not in the way.

    The wall is grown by the body half-width and the walk goes corner to corner (the shortest path round a convex block),
    using only the corners on one side of the line.
    """
    walls = scene.of("wall")
    if len(walls) != 1:
        return None
    r = walls[0].rect
    grown = (r.x0 - BODY_HALF_WIDTH, r.z0 - BODY_HALF_WIDTH, r.x1 + 1 + BODY_HALF_WIDTH, r.z1 + 1 + BODY_HALF_WIDTH)
    start, goal = (view.x, view.z), scene.target
    if not _crosses(grown, start, goal):
        return None
    eps = 1e-3
    corners = [(x, z) for x in (grown[0] - eps, grown[2] + eps) for z in (grown[1] - eps, grown[3] + eps)]
    rx, rz = right_of(yaw_toward(start, goal))
    on_right = {c: (c[0] - start[0]) * rx + (c[1] - start[1]) * rz > 0 for c in corners}
    return {
        "left": _shortest(start, goal, [c for c in corners if not on_right[c]], grown),
        "right": _shortest(start, goal, [c for c in corners if on_right[c]], grown),
    }


def yaw_toward(start: tuple[float, float], goal: tuple[float, float]) -> float:
    """The yaw that faces from start to goal, the inverse of `facing`."""
    return math.degrees(math.atan2(-(goal[0] - start[0]), goal[1] - start[1]))


def _shortest(start: tuple[float, float], goal: tuple[float, float], corners: list[tuple[float, float]], rect: tuple[float, float, float, float]) -> float:
    """Dijkstra over start, the corners and the goal, with an edge wherever the segment misses the rectangle."""
    nodes = [start, *corners, goal]
    best = {0: 0.0}
    done: set[int] = set()
    while len(done) < len(nodes):
        open_nodes = [i for i in best if i not in done]
        if not open_nodes:
            return math.inf
        i = min(open_nodes, key=best.__getitem__)
        if i == len(nodes) - 1:
            return best[i]
        done.add(i)
        for j, node in enumerate(nodes):
            if j not in done and not _crosses(rect, nodes[i], node):
                best[j] = min(best.get(j, math.inf), best[i] + math.dist(nodes[i], node))
    return best.get(len(nodes) - 1, math.inf)


def wall_detour(scene: Scene, view: View) -> str | None:
    """`left` or `right` when a wall stands between the player and the gold and one way round is clearly shorter; `no_wall` when none does.
    Not labelled with more than one wall: the ways round are measured for a single wall only."""
    if not on_ground_level(scene, view) or len(scene.of("wall")) > 1:
        return None
    lengths = detour_lengths(scene, view)
    if lengths is None:
        return "no_wall"
    off_axis = abs((yaw_toward((view.x, view.z), scene.target) - view.yaw + 180) % 360 - 180)
    if off_axis > MAX_DETOUR_OFF_AXIS or not _wall_on_screen(scene, view):
        return None
    if abs(lengths["left"] - lengths["right"]) < DETOUR_MARGIN:
        return None
    return min(lengths, key=lengths.__getitem__)


def _wall_on_screen(scene: Scene, view: View) -> bool:
    """Whether the point where the straight line to the gold meets the wall is on screen."""
    r = scene.of("wall")[0].rect
    (sx, sz), (tx, tz) = (view.x, view.z), scene.target
    steps = 400
    for i in range(steps + 1):
        x, z = sx + (tx - sx) * i / steps, sz + (tz - sz) * i / steps
        if r.contains(math.floor(x), math.floor(z)):
            return on_screen(screen_point(view, (x, scene.ground_y + 1, z)))
    return False


Labeller = Callable[[Scene, View], str | None]


def nudged(view: View, step: float, turn: float) -> list[View]:
    """The view and its neighbours a position step and a camera turn away: what the pose could have been at capture."""
    return [view] + [replace(view, x=view.x + dx, z=view.z + dz) for dx, dz in ((step, 0), (-step, 0), (0, step), (0, -step))] + [
        replace(view, yaw=view.yaw + turn), replace(view, yaw=view.yaw - turn), replace(view, pitch=view.pitch + turn), replace(view, pitch=view.pitch - turn)
    ]


def stable_label(labeller: Labeller, scene: Scene, view: View, step: float, turn: float) -> str | None:
    """The label when every nudged view agrees, else None."""
    answers = {labeller(scene, v) for v in nudged(view, step, turn)}
    return answers.pop() if len(answers) == 1 else None
