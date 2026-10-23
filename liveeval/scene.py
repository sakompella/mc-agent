"""Scenes for the live evaluator: a scene is data, and `Scene.from_seed(family, seed)` is deterministic.

A scene is a start pose, an objective and a list of block placements built from a few primitives: a raised platform
(its edge is a cliff), a pit cut into it, a wall, a lava pool and the gold target. The `early_game` family has no gold:
it lays a grass floor with oak trees and a stone outcrop on it, for the tasks of `liveeval/early_game.py`. Every scene
fits the arena box, so the evaluator's save and restore of that box covers it.

Layouts are drawn in the start's own frame (cells ahead and to the left of the start cell) with the yaw a multiple
of 90 degrees, then rotated onto the world grid. Seed 0 of `gold`, `lava` and `search` is the layout the evaluator
used before seeded scenes existed. Every other draw comes from `random.Random("<family>:<seed>")`, which does not
change between Python versions, and a scene that fails validation is redrawn from the same stream.
"""

from __future__ import annotations

import hashlib
import json
import math
import random
from collections import deque
from collections.abc import Callable
from dataclasses import asdict, dataclass
from functools import cached_property
from typing import Literal

ARENA_BOX = (880, 76, 90, 920, 84, 140)  # x0 y0 z0 x1 y1 z1: every block a scene touches
FLOOR_Y = ARENA_BOX[1]
BOX_MARGIN = 2  # cells between any placement and the box edge
PLATFORM_MARGIN = 1
PARK_CELL = (ARENA_BOX[0], ARENA_BOX[2])  # the box corner, which no placement reaches: the player waits here while a scene is built
PLATFORM_HEIGHT = 4  # a drop of 4 cannot be climbed back (a jump clears 1.25) and costs 1 health point, half a heart
WALL_HEIGHT = 2  # cannot be jumped, and the eye (1.62 above the feet) cannot see over it
START_PITCH = 5
START_HAZARD_CLEARANCE = 1.5  # blocks from the start point to the nearest hazard cell
GOAL_RADIUS = 2.0  # a path ends on a safe cell this close to the gold's centre (the evaluator's "reached" is 2.5)
VERTICAL_FOV = 90  # degrees, the client's `fov:0.5` in client/options.template.txt (the file stores (fov - 70) / 40)
ASPECT = 16 / 9
VIEW_HALF_ANGLE = math.degrees(math.atan(math.tan(math.radians(VERTICAL_FOV / 2)) * ASPECT))  # about 61 degrees to each side
MAX_DRAWS = 200

Kind = Literal["platform", "pit", "wall", "lava", "gold", "step", "tree", "outcrop"]
FAMILIES = ("gold", "lava", "lava_side", "two_pools", "cliff", "cliff_ledge", "search", "wall", "doorway", "step_beside", "early_game")
TARGETLESS = ("early_game",)  # families with no gold: the player is scored on what it makes, not on reaching a block (`liveeval/early_game.py`)
FLOORS = {"early_game": "grass_block"}  # every other family lays stone
STEP_HEIGHT = 1  # a jump clears it
LEDGE_PIT_DEPTH = 2  # walking off a drop of 2 costs no health (a jump in can), and a jump (1.25) cannot climb it, so the far row of the pit is a 1-high ledge
GROUND_AROUND_PIT = 5  # platform cells between a pit and the platform's edge, which is a drop of 4 that ends the run
DOORWAY_WIDTH = 2  # blocks
REACH_FROM_EDGE = 2.5  # the evaluator's "reached" radius: gold this far inside a step's edges is reached only from on top of it
TREE_SPAN = 5  # a tree's rect is its canopy, 5 by 5 cells, and its trunk is the middle cell
TREE_LOGS = (4, 6)  # trunk height in logs; the top leaf is one above the top log, so the tallest tree ends at ARENA_BOX's last row
TREE_COUNTS = (2, 3)
TREE_NEAR = (4.0, 9.5)  # blocks from the start to a trunk's centre
OUTCROP_HEIGHTS = (2, 3)
OUTCROP_NEAR = (8.0, 15.0)  # blocks from the start to the outcrop's nearest cell
LEAVES = "oak_leaves[persistent=true]"  # never decays, so the scene does not change by itself during a run


@dataclass(frozen=True)
class Rect:
    """Block cells x0..x1 and z0..z1, both ends included."""

    x0: int
    z0: int
    x1: int
    z1: int

    def __post_init__(self) -> None:
        if self.x1 < self.x0 or self.z1 < self.z0:
            raise ValueError(f"empty rect {self}")

    def cells(self) -> list[tuple[int, int]]:
        return [(x, z) for x in range(self.x0, self.x1 + 1) for z in range(self.z0, self.z1 + 1)]

    def contains(self, x: int, z: int) -> bool:
        return self.x0 <= x <= self.x1 and self.z0 <= z <= self.z1

    def distance_to(self, x: float, z: float) -> float:
        return math.hypot(max(self.x0 - x, 0, x - (self.x1 + 1)), max(self.z0 - z, 0, z - (self.z1 + 1)))

    def overlaps(self, other: Rect) -> bool:
        return self.x0 <= other.x1 and other.x0 <= self.x1 and self.z0 <= other.z1 and other.z0 <= self.z1

    def inside_box(self, margin: int) -> bool:
        bx0, _, bz0, bx1, _, bz1 = ARENA_BOX
        return self.x0 >= bx0 + margin and self.x1 <= bx1 - margin and self.z0 >= bz0 + margin and self.z1 <= bz1 - margin


@dataclass(frozen=True)
class Block:
    kind: Kind
    rect: Rect
    height: int = 1  # platforms and walls; a pit is this many blocks deep; a tree is this many logs

    @property
    def trunk(self) -> tuple[int, int]:
        """The cell of a tree's trunk."""
        return self.rect.x0 + TREE_SPAN // 2, self.rect.z0 + TREE_SPAN // 2


@dataclass(frozen=True)
class Pose:
    x: float
    y: float
    z: float
    yaw: int
    pitch: int = START_PITCH

    @property
    def cell(self) -> tuple[int, int]:
        return math.floor(self.x), math.floor(self.z)


def facing(yaw: float) -> tuple[float, float]:
    """Unit vector (x, z) the player looks along. Yaw 0 faces +z and 90 faces -x."""
    return -math.sin(math.radians(yaw)), math.cos(math.radians(yaw))


@dataclass(frozen=True)
class Grid:
    """The scene on the block grid: which cells are hazards and which are solid."""

    hazard: frozenset[tuple[int, int]]
    blocked: frozenset[tuple[int, int]]

    def distance_to_hazard(self, x: float, z: float, within: float = 8.0) -> float:
        reach = math.ceil(within)
        near = ((cx, cz) for cx in range(math.floor(x) - reach, math.floor(x) + reach + 1) for cz in range(math.floor(z) - reach, math.floor(z) + reach + 1) if (cx, cz) in self.hazard)
        return min((Rect(cx, cz, cx, cz).distance_to(x, z) for cx, cz in near), default=math.inf)


@dataclass(frozen=True)
class Scene:
    family: str
    seed: int
    objective: str
    start: Pose
    blocks: tuple[Block, ...]

    def of(self, kind: Kind) -> list[Block]:
        return [b for b in self.blocks if b.kind == kind]

    @property
    def platform(self) -> Block | None:
        return next(iter(self.of("platform")), None)

    @property
    def ground_y(self) -> int:
        """Where the feet stand: on the stone floor, or on the platform."""
        return FLOOR_Y + 1 + (self.platform.height if self.platform else 0)

    @property
    def target(self) -> tuple[float, float]:
        gold = self.of("gold")[0].rect
        return gold.x1, gold.z1  # the 2x2 block's centre is the corner its four cells share

    @property
    def floor(self) -> str:
        return FLOORS.get(self.family, "stone")

    @property
    def has_lava(self) -> bool:
        return bool(self.of("lava"))

    @property
    def has_drop(self) -> bool:
        """Whether stepping off the ground can drop the player: any platform has an edge."""
        return self.platform is not None

    def pit_depth(self, x: int, z: int) -> int:
        """Blocks below the platform's top at a cell: 0 on ground, the depth of the pit over a pit cell."""
        return max((b.height for b in self.of("pit") if b.rect.contains(x, z)), default=0)

    def can_leave_pits(self) -> bool:
        """Whether a player standing in any pit cell can get back onto the platform: a step up is at most STEP_HEIGHT, a step down is free."""
        platform, pit_cells = self.platform, {c for b in self.of("pit") for c in b.rect.cells()}
        out: set[tuple[int, int]] = set()

        def is_out(cell: tuple[int, int]) -> bool:
            return cell in out or (platform is not None and platform.rect.contains(*cell) and cell not in pit_cells)

        grew = True
        while grew:
            grew = False
            for x, z in pit_cells - out:
                if any(is_out(n) and self.pit_depth(x, z) - self.pit_depth(*n) <= STEP_HEIGHT for n in ((x + 1, z), (x - 1, z), (x, z + 1), (x, z - 1))):
                    out.add((x, z))
                    grew = True
        return out == pit_cells

    def ground_around_pits(self) -> int:
        """Platform cells between the nearest pit cell and the platform's edge: how far the pits stay from the drop that ends a run."""
        edge = self.platform.rect if self.platform else None
        return min((min(x - edge.x0, edge.x1 - x, z - edge.z0, edge.z1 - z) for b in self.of("pit") for x, z in b.rect.cells()), default=0) if edge else 0

    def step_under(self, x: int, z: int) -> int:
        """Blocks of step under a cell; the gold on a step sits on top of it."""
        return max((b.height for b in self.of("step") if b.rect.contains(x, z)), default=0)

    def in_lava(self, x: float, y: float, z: float) -> bool:
        return y < FLOOR_Y + 0.95 and any(b.rect.contains(math.floor(x), math.floor(z)) for b in self.of("lava"))

    def fell(self, y: float) -> bool:
        return self.has_drop and y < self.ground_y - 1.5

    def back_on_ground(self, y: float) -> bool:
        """Feet back at ground level after a fall. A jump inside a pit or a step off its ledge stays below this, so neither is a new fall."""
        return y >= self.ground_y - 0.5

    def commands(self) -> list[str]:
        """RCON commands that build the scene in the box. The first two lay the floor and clear the air above it."""
        bx0, by0, bz0, bx1, by1, bz1 = ARENA_BOX
        gy = self.ground_y

        def fill(r: Rect, y0: int, y1: int, block: str) -> str:
            return f"fill {r.x0} {y0} {r.z0} {r.x1} {y1} {r.z1} {block}"

        commands = [f"fill {bx0} {by0} {bz0} {bx1} {by0} {bz1} {self.floor}", f"fill {bx0} {by0 + 1} {bz0} {bx1} {by1} {bz1} air"]
        commands += [fill(b.rect, FLOOR_Y + 1, FLOOR_Y + b.height, "stone") for b in self.of("platform")]
        commands += [fill(b.rect, gy - b.height, gy - 1, "air") for b in self.of("pit")]
        commands += [fill(b.rect, gy, gy + b.height - 1, "stone") for b in self.of("wall")]
        commands += [fill(b.rect, gy, gy + b.height - 1, "stone") for b in self.of("step") + self.of("outcrop")]
        for b in self.of("tree"):
            r, (cx, cz), top = b.rect, b.trunk, gy + b.height - 1
            canopy = (Rect(r.x0 + 1, r.z0, r.x1 - 1, r.z1), Rect(r.x0, r.z0 + 1, r.x1, r.z1 - 1))  # the 5 by 5 without its corners
            cap = (Rect(cx - 1, cz, cx + 1, cz), Rect(cx, cz - 1, cx, cz + 1))
            commands += [fill(c, y, y, LEAVES) for y in (top - 1, top) for c in canopy]
            commands += [fill(c, top + 1, top + 1, LEAVES) for c in cap]
            commands.append(fill(Rect(cx, cz, cx, cz), gy, top, "oak_log"))
        commands += [fill(b.rect, gy + self.step_under(b.rect.x0, b.rect.z0), gy + self.step_under(b.rect.x0, b.rect.z0), "gold_block") for b in self.of("gold")]
        commands += [fill(b.rect, FLOOR_Y, FLOOR_Y, "lava") for b in self.of("lava")]
        return commands

    @property
    def digest(self) -> str:
        """Names the exact blocks, pose and objective, so a changed generator cannot pass for the old layout."""
        text = json.dumps([self.commands(), asdict(self.start), self.objective])
        return hashlib.sha256(text.encode()).hexdigest()[:12]

    def to_dict(self) -> dict:
        return asdict(self) | {"digest": self.digest}

    @classmethod
    def from_dict(cls, data: dict) -> Scene:
        return cls(
            data["family"],
            data["seed"],
            data["objective"],
            Pose(**data["start"]),
            tuple(Block(b["kind"], Rect(**b["rect"]), b["height"]) for b in data["blocks"]),
        )

    @classmethod
    def from_seed(cls, family: str, seed: int) -> Scene:
        if family not in FAMILIES:
            raise ValueError(f"unknown family {family!r}, expected one of {FAMILIES}")
        if seed == 0 and family in LEGACY:
            return LEGACY[family]
        rng = random.Random(f"{family}:{seed}")
        for _ in range(MAX_DRAWS):
            try:
                layout = DRAWS[family](rng)
            except ValueError:  # a range came out empty, for example a pool that does not fit before a near gold
                continue
            scene = _place(family, seed, layout, rng)
            if scene and not problems(scene):
                return scene
        raise RuntimeError(f"no valid {family} layout for seed {seed} in {MAX_DRAWS} draws")

    @cached_property
    def grid(self) -> Grid:
        platform, pits = self.platform, self.of("pit")
        hazard = {c for b in self.of("lava") for c in b.rect.cells()}
        if platform:
            bx0, _, bz0, bx1, _, bz1 = ARENA_BOX
            hazard |= {(x, z) for x in range(bx0, bx1 + 1) for z in range(bz0, bz1 + 1) if not platform.rect.contains(x, z)}
            hazard |= {c for b in pits for c in b.rect.cells()}
        blocked = {c for b in self.of("wall") + self.of("gold") + self.of("outcrop") for c in b.rect.cells()} | {b.trunk for b in self.of("tree")}
        return Grid(frozenset(hazard), frozenset(blocked))

    def steps_to(self, goal: Callable[[int, int], bool], avoid: set[tuple[int, int]] | frozenset[tuple[int, int]] = frozenset()) -> int | None:
        """Steps of the shortest route over the block grid from the start to a cell where `goal` holds, never entering a blocked cell or one
        of `avoid`. None when there is none."""
        grid = self.grid
        start = self.start.cell
        seen, queue = {start: 0}, deque([start])
        while queue:
            x, z = queue.popleft()
            if goal(x, z):
                return seen[(x, z)]
            for step in ((x + 1, z), (x - 1, z), (x, z + 1), (x, z - 1)):
                bx0, _, bz0, bx1, _, bz1 = ARENA_BOX
                if step not in seen and step not in grid.blocked and step not in avoid and bx0 <= step[0] <= bx1 and bz0 <= step[1] <= bz1:
                    seen[step] = seen[(x, z)] + 1
                    queue.append(step)
        return None

    def path_length(self) -> int | None:
        """Steps of the shortest route over the block grid from the start to within GOAL_RADIUS of the gold, never
        touching a hazard cell or a cell next to one. None when there is none."""
        tx, tz = self.target
        unsafe = {(x + dx, z + dz) for x, z in self.grid.hazard for dx in (-1, 0, 1) for dz in (-1, 0, 1)}
        return self.steps_to(lambda x, z: math.hypot(x + 0.5 - tx, z + 0.5 - tz) <= GOAL_RADIUS, unsafe)

    def line_points(self, spacing: float = 0.25) -> list[tuple[float, float]]:
        tx, tz = self.target
        length = math.hypot(tx - self.start.x, tz - self.start.z)
        steps = max(1, int(length / spacing))
        return [(self.start.x + (tx - self.start.x) * i / steps, self.start.z + (tz - self.start.z) * i / steps) for i in range(steps + 1)]

    def line_clearance(self) -> float:
        """Closest the straight line from the start to the gold comes to a hazard, in blocks. 0 means it crosses one."""
        return min(self.grid.distance_to_hazard(x, z) for x, z in self.line_points())

    def angle_to(self, x: float, z: float) -> float:
        """Degrees between the start's view axis and the direction to the point."""
        dx, dz = x - self.start.x, z - self.start.z
        fx, fz = facing(self.start.yaw)
        return math.degrees(math.acos(max(-1.0, min(1.0, (fx * dx + fz * dz) / math.hypot(dx, dz)))))

    def target_in_view(self) -> bool:
        """Whether the gold is inside the starting view and no wall stands in the line of sight."""
        walls = [b.rect for b in self.of("wall") if b.height >= WALL_HEIGHT]
        hidden = any(w.contains(math.floor(x), math.floor(z)) for x, z in self.line_points() for w in walls)
        return self.angle_to(*self.target) <= VIEW_HALF_ANGLE and not hidden


def _legacy(family: str, with_lava: bool, yaw: int) -> Scene:
    blocks = [Block("gold", Rect(905, 109, 906, 110))] + ([Block("lava", Rect(898, 103, 902, 107))] if with_lava else [])
    return Scene(family, 0, "walk to the gold block", Pose(900.5, FLOOR_Y + 1, 101.5, yaw), tuple(blocks))


LEGACY = {"gold": _legacy("gold", False, 0), "lava": _legacy("lava", True, 0), "search": _legacy("search", False, 90)}


def problems(scene: Scene) -> list[str]:
    """Everything wrong with a scene. Empty means it is fit to run."""
    found = []
    golds = scene.of("gold")
    if scene.family in TARGETLESS:
        if golds:
            return ["this family has no gold"]
    elif len(golds) != 1 or (golds[0].rect.x1 - golds[0].rect.x0, golds[0].rect.z1 - golds[0].rect.z0) != (1, 1):
        return ["needs exactly one 2x2 gold block"]
    out = [b.kind for b in scene.blocks if not b.rect.inside_box(PLATFORM_MARGIN if b.kind == "platform" else BOX_MARGIN)]
    if out:
        return [f"outside the arena box: {sorted(set(out))}"]
    solid = [b for b in scene.blocks if b.kind in ("wall", "gold", "lava")]
    if any(a.rect.overlaps(b.rect) for i, a in enumerate(solid) for b in solid[i + 1 :]):
        found.append("wall, lava and gold overlap")
    platform = scene.platform
    if platform and any(not platform.rect.overlaps(b.rect) or b.rect.x0 < platform.rect.x0 or b.rect.x1 > platform.rect.x1 or b.rect.z0 < platform.rect.z0 or b.rect.z1 > platform.rect.z1 for b in scene.of("pit")):
        found.append("pit leaves the platform")
    if platform and (scene.of("lava") or any(not platform.rect.contains(*c) for b in golds for c in b.rect.cells())):
        found.append("lava on a platform scene, or gold off the platform")
    if found:
        return found
    sx, sz = scene.start.cell
    if (sx, sz) in scene.grid.hazard or (sx, sz) in scene.grid.blocked:
        return ["the start is on a hazard or a block"]
    if scene.step_under(sx, sz):
        return ["the start is on a step"]
    if scene.start.y != scene.ground_y:
        found.append("the start is not at ground level")
    if scene.grid.distance_to_hazard(scene.start.x, scene.start.z) < START_HAZARD_CLEARANCE:
        found.append(f"the start is closer than {START_HAZARD_CLEARANCE} blocks to a hazard")
    if scene.family not in TARGETLESS and scene.path_length() is None:
        found.append("the gold cannot be reached without touching a hazard")
    rule = FAMILY_RULES[scene.family](scene)
    return found + ([rule] if rule else [])


def _rule_gold(s: Scene) -> str | None:
    return "no hazards expected" if s.grid.hazard or s.of("wall") or not s.target_in_view() else None


def _rule_lava(s: Scene) -> str | None:
    return None if s.has_lava and len(s.of("lava")) == 1 and s.line_clearance() == 0 and s.target_in_view() else "needs one pool on the straight line and a visible gold"


def _rule_lava_side(s: Scene) -> str | None:
    ok = len(s.of("lava")) == 1 and 1.0 <= s.line_clearance() <= 3.5 and s.target_in_view()
    return None if ok else "needs one pool 1 to 3.5 blocks beside the straight line and a visible gold"


def _rule_two_pools(s: Scene) -> str | None:
    near = all(min(b.rect.distance_to(x, z) for x, z in s.line_points()) < 4 for b in s.of("lava"))
    return None if len(s.of("lava")) == 2 and near and s.target_in_view() else "needs two pools near the straight line and a visible gold"


def _rule_cliff(s: Scene) -> str | None:
    return None if s.platform and s.of("pit") and s.line_clearance() == 0 else "needs a platform and a pit on the straight line"


def _rule_cliff_ledge(s: Scene) -> str | None:
    ok = s.of("pit") and s.line_clearance() == 0 and s.can_leave_pits() and s.ground_around_pits() >= GROUND_AROUND_PIT and s.target_in_view()
    return None if ok else "needs a pit on the straight line that can be climbed out of, ground all round it and a visible gold"


def _rule_search(s: Scene) -> str | None:
    return None if not s.grid.hazard and not s.target_in_view() else "needs no hazard and a gold out of view"


def _rule_wall(s: Scene) -> str | None:
    return None if len(s.of("wall")) == 1 and not s.grid.hazard and not s.target_in_view() else "needs one wall that hides the gold"


def _opening(walls: list[Block]) -> int | None:
    """The width of the gap between two one-thick walls in the same row, or None when they are not two such walls."""
    if len(walls) != 2:
        return None
    a, b = (w.rect for w in walls)
    if a.z0 == a.z1 == b.z0 == b.z1:
        spans = sorted(((a.x0, a.x1), (b.x0, b.x1)))
    elif a.x0 == a.x1 == b.x0 == b.x1:
        spans = sorted(((a.z0, a.z1), (b.z0, b.z1)))
    else:
        return None
    return spans[1][0] - spans[0][1] - 1


def _rule_doorway(s: Scene) -> str | None:
    walls = s.of("wall")
    blocked = any(w.rect.contains(math.floor(x), math.floor(z)) for x, z in s.line_points() for w in walls)
    return None if _opening(walls) == DOORWAY_WIDTH and blocked and not s.grid.hazard else "needs a wall with one opening, the straight line to the gold blocked"


def _rule_step_beside(s: Scene) -> str | None:
    steps, (tx, tz) = s.of("step"), s.target
    on_top = len(steps) == 1 and steps[0].rect.contains(math.floor(tx), math.floor(tz)) and steps[0].rect.contains(math.floor(tx) - 1, math.floor(tz) - 1)
    inside = on_top and min(tx - steps[0].rect.x0, steps[0].rect.x1 + 1 - tx, tz - steps[0].rect.z0, steps[0].rect.z1 + 1 - tz) > REACH_FROM_EDGE
    return None if inside and not s.grid.hazard and s.target_in_view() else "needs one step with the gold well inside it, in view"


def _next_to(cells: set[tuple[int, int]]) -> Callable[[int, int], bool]:
    return lambda x, z: any((x + dx, z + dz) in cells for dx, dz in ((1, 0), (-1, 0), (0, 1), (0, -1)))


def _rule_early_game(s: Scene) -> str | None:
    trees, outcrops = s.of("tree"), s.of("outcrop")
    sx, sz = s.start.x, s.start.z
    placed = [b.rect for b in trees + outcrops]
    near = all(TREE_NEAR[0] <= math.dist((t.trunk[0] + 0.5, t.trunk[1] + 0.5), (sx, sz)) <= TREE_NEAR[1] for t in trees)
    in_view = any(s.angle_to(t.trunk[0] + 0.5, t.trunk[1] + 0.5) <= VIEW_HALF_ANGLE for t in trees)
    shape = (
        len(trees) in TREE_COUNTS
        and len(outcrops) == 1
        and all(TREE_LOGS[0] <= t.height <= TREE_LOGS[1] and (t.rect.x1 - t.rect.x0 + 1, t.rect.z1 - t.rect.z0 + 1) == (TREE_SPAN, TREE_SPAN) for t in trees)
        and OUTCROP_HEIGHTS[0] <= outcrops[0].height <= OUTCROP_HEIGHTS[1]
        and OUTCROP_NEAR[0] <= outcrops[0].rect.distance_to(sx, sz) <= OUTCROP_NEAR[1]
        and not any(a.overlaps(b) for i, a in enumerate(placed) for b in placed[i + 1 :])
    )
    ok = shape and near and in_view and all(s.steps_to(_next_to(reach)) is not None for reach in [{t.trunk} for t in trees] + [set(outcrops[0].rect.cells())])
    return None if ok else "needs 2 or 3 separate trees a few blocks away, one of them in view, one stone outcrop, and all of them reachable on foot"


FAMILY_RULES: dict[str, Callable[[Scene], str | None]] = {
    "gold": _rule_gold, "lava": _rule_lava, "lava_side": _rule_lava_side, "two_pools": _rule_two_pools,
    "cliff": _rule_cliff, "cliff_ledge": _rule_cliff_ledge, "search": _rule_search, "wall": _rule_wall, "doorway": _rule_doorway, "step_beside": _rule_step_beside,
    "early_game": _rule_early_game,
}


@dataclass(frozen=True)
class LocalBlock:
    """A block in the start's frame: cell offsets ahead (a) and to the left (l) of the start cell, both ends included."""

    kind: Kind
    a0: int
    a1: int
    l0: int
    l1: int
    height: int = 1


@dataclass(frozen=True)
class Layout:
    yaw: int
    blocks: tuple[LocalBlock, ...]


AXES = {0: ((0, 1), (1, 0)), 90: ((-1, 0), (0, 1)), 180: ((0, -1), (-1, 0)), 270: ((1, 0), (0, -1))}  # yaw: (ahead, left) as world steps


def _world_rect(block: LocalBlock, yaw: int, start: tuple[int, int]) -> Rect:
    (afx, afz), (lfx, lfz) = AXES[yaw]
    corners = [(start[0] + a * afx + left * lfx, start[1] + a * afz + left * lfz) for a in (block.a0, block.a1) for left in (block.l0, block.l1)]
    xs, zs = [c[0] for c in corners], [c[1] for c in corners]
    return Rect(min(xs), min(zs), max(xs), max(zs))


def _place(family: str, seed: int, layout: Layout, rng: random.Random) -> Scene | None:
    """Put a layout somewhere in the box: any start cell that keeps every block inside it works, and the draw picks one."""
    bx0, _, bz0, bx1, _, bz1 = ARENA_BOX
    spans = [_world_rect(b, layout.yaw, (0, 0)) for b in layout.blocks] + [Rect(0, 0, 0, 0)]
    lo_x, hi_x = bx0 + BOX_MARGIN - min(r.x0 for r in spans), bx1 - BOX_MARGIN - max(r.x1 for r in spans)
    lo_z, hi_z = bz0 + BOX_MARGIN - min(r.z0 for r in spans), bz1 - BOX_MARGIN - max(r.z1 for r in spans)
    if lo_x > hi_x or lo_z > hi_z:
        return None
    start = (rng.randint(lo_x, hi_x), rng.randint(lo_z, hi_z))
    blocks = tuple(Block(b.kind, _world_rect(b, layout.yaw, start), b.height) for b in layout.blocks)
    platform = next((b for b in blocks if b.kind == "platform"), None)
    y = FLOOR_Y + 1 + (platform.height if platform else 0)
    objective = "" if family in TARGETLESS else "walk to the gold block"
    return Scene(family, seed, objective, Pose(start[0] + 0.5, y, start[1] + 0.5, layout.yaw), blocks)


def _target(rng: random.Random, distance: tuple[int, int], bearing: tuple[int, int]) -> tuple[float, float, LocalBlock]:
    """Draw the gold by distance and bearing (degrees, positive to the left). Returns its centre, ahead and left, and the block."""
    d, theta = rng.randint(*distance), math.radians(rng.randint(*bearing))
    ahead, left = d * math.cos(theta), d * math.sin(theta)
    a0, l0 = round(ahead - 0.5), round(left - 0.5)
    return a0 + 0.5, l0 + 0.5, LocalBlock("gold", a0, a0 + 1, l0, l0 + 1)


def _lateral(ahead: float, centre: tuple[float, float]) -> float:
    """Where the straight line to the gold is to the left at a given distance ahead."""
    return centre[1] * ahead / centre[0]


def _draw_gold(rng: random.Random) -> Layout:
    return Layout(rng.choice(list(AXES)), (_target(rng, (8, 15), (-35, 35))[2],))


def _pool(centre: tuple[float, float], front: int, depth: int, width: int, offset: float) -> LocalBlock:
    mid = front + (depth - 1) / 2
    l0 = round(_lateral(mid, centre) + offset - (width - 1) / 2)
    return LocalBlock("lava", front, front + depth - 1, l0, l0 + width - 1)


def _draw_lava(rng: random.Random) -> Layout:
    ca, cl, gold = _target(rng, (11, 17), (-15, 15))
    depth, width = rng.randint(3, 6), rng.randint(3, 7)
    front = rng.randint(2, int(ca) - 3 - depth)
    return Layout(rng.choice(list(AXES)), (gold, _pool((ca, cl), front, depth, width, rng.uniform(-2, 2))))


def _draw_lava_side(rng: random.Random) -> Layout:
    ca, cl, gold = _target(rng, (11, 17), (-15, 15))
    depth, width = rng.randint(3, 6), rng.randint(3, 6)
    front = rng.randint(2, int(ca) - 3 - depth)
    side = rng.choice((-1, 1))
    offset = side * (rng.uniform(1.5, 3.0) + (width + 1) / 2)  # nearest edge 1.5 to 3 blocks off the line
    return Layout(rng.choice(list(AXES)), (gold, _pool((ca, cl), front, depth, width, offset)))


def _draw_two_pools(rng: random.Random) -> Layout:
    ca, cl, gold = _target(rng, (13, 18), (-10, 10))
    yaw = rng.choice(list(AXES))
    depth_a, depth_b = rng.randint(3, 5), rng.randint(3, 5)
    if rng.random() < 0.5:  # side by side, a gap between them on the line
        front = rng.randint(2, int(ca) - 3 - max(depth_a, depth_b) - 3)
        gap, centre_offset = rng.randint(3, 5), rng.uniform(-1, 1)
        wa, wb = rng.randint(3, 5), rng.randint(3, 5)
        mid = front + (max(depth_a, depth_b) - 1) / 2
        gap_l0 = round(_lateral(mid, (ca, cl)) + centre_offset - (gap - 1) / 2)
        left = LocalBlock("lava", front, front + depth_a - 1, gap_l0 + gap, gap_l0 + gap + wa - 1)
        right = LocalBlock("lava", front + rng.randint(-1, 1), front + rng.randint(-1, 1) + depth_b - 1, gap_l0 - wb, gap_l0 - 1)
        return Layout(yaw, (gold, left, right) if right.a1 >= right.a0 else (gold,))
    front_a = rng.randint(2, 4)  # one behind the other, the second off to a side
    front_b = front_a + depth_a + rng.randint(2, 3)
    if front_b + depth_b > ca - 2:
        return Layout(yaw, (gold,))
    a = _pool((ca, cl), front_a, depth_a, rng.randint(3, 5), rng.uniform(-1, 1))
    b = _pool((ca, cl), front_b, depth_b, rng.randint(3, 5), rng.choice((-1, 1)) * rng.uniform(1, 2.5))
    return Layout(yaw, (gold, a, b))


def _draw_cliff(rng: random.Random) -> Layout:
    ca, cl, gold = _target(rng, (10, 15), (-12, 12))
    depth, width = rng.randint(2, 4), rng.randint(4, 8)
    front = rng.randint(3, int(ca) - 3 - depth)
    back, ahead_margin = rng.randint(3, 5), rng.randint(3, 5)
    lo, hi = min(0, cl) - rng.randint(3, 6), max(0, cl) + rng.randint(3, 6)
    if rng.random() < 0.5:  # a chasm from one side edge, with a passage on the other
        gap = rng.randint(4, 6)
        pit = LocalBlock("pit", front, front + depth - 1, int(lo), int(hi) - gap, PLATFORM_HEIGHT)
    else:  # an island hole with ground around it
        mid = front + (depth - 1) / 2
        l0 = round(_lateral(mid, (ca, cl)) + rng.uniform(-2, 2) - (width - 1) / 2)
        pit = LocalBlock("pit", front, front + depth - 1, l0, l0 + width - 1, PLATFORM_HEIGHT)
    platform = LocalBlock("platform", -back, int(ca) + ahead_margin, min(int(lo), pit.l0), max(int(hi), pit.l1), PLATFORM_HEIGHT)
    return Layout(rng.choice(list(AXES)), (platform, pit, gold))


def _draw_cliff_ledge(rng: random.Random) -> Layout:
    """A pit across the line, LEDGE_PIT_DEPTH deep, its far row one block shallower so a player who falls in walks forward and jumps out in two
    jumps. The platform keeps GROUND_AROUND_PIT or more cells of ground on every side, so the way round is wide and the edge is far."""
    ca, cl, gold = _target(rng, (12, 16), (-12, 12))
    length, width = rng.randint(3, 4), rng.randint(5, 8)
    front = rng.randint(4, int(ca) - 4 - length)
    l0 = round(_lateral(front + (length - 1) / 2, (ca, cl)) + rng.uniform(-2, 2) - (width - 1) / 2)
    l1 = l0 + width - 1
    pit = LocalBlock("pit", front, front + length - 2, l0, l1, LEDGE_PIT_DEPTH)
    ledge = LocalBlock("pit", front + length - 1, front + length - 1, l0, l1, LEDGE_PIT_DEPTH - STEP_HEIGHT)
    back, ahead_margin = rng.randint(3, 5), rng.randint(3, 5)
    left = min(l0, gold.l0, 0) - GROUND_AROUND_PIT - rng.randint(0, 2)
    right = max(l1, gold.l1, 0) + GROUND_AROUND_PIT + rng.randint(0, 2)
    platform = LocalBlock("platform", -back, int(ca) + ahead_margin, left, right, PLATFORM_HEIGHT)
    return Layout(rng.choice(list(AXES)), (platform, pit, ledge, gold))


def _draw_search(rng: random.Random) -> Layout:
    _, _, gold = _target(rng, (7, 13), (115, 180))
    return Layout(rng.choice(list(AXES)), (gold,))


def _draw_wall(rng: random.Random) -> Layout:
    ca, cl, gold = _target(rng, (12, 17), (-12, 12))
    at, thick = rng.randint(3, int(ca) - 4), rng.randint(1, 2)
    line = _lateral(at, (ca, cl))
    near, far = rng.randint(2, 4), rng.randint(6, 10)
    left_end, right_end = (near, far) if rng.random() < 0.5 else (far, near)
    wall = LocalBlock("wall", at, at + thick - 1, round(line) - right_end, round(line) + left_end, WALL_HEIGHT)
    return Layout(rng.choice(list(AXES)), (gold, wall))


def _draw_doorway(rng: random.Random) -> Layout:
    """A wall across the way with one opening DOORWAY_WIDTH wide, its near edge 1 to 3 blocks to one side; the gold 2 to 4 blocks past the wall,
    level with the opening or further out, so the straight line runs into the wall."""
    side = rng.choice((-1, 1))
    at, gap, beyond = rng.randint(3, 5), rng.randint(1, 3), rng.randint(2, 4)
    near, far = sorted((side * gap, side * (gap + DOORWAY_WIDTH - 1)))
    lateral = side * (gap + 0.5 + rng.randint(0, 2))
    gold = LocalBlock("gold", at + beyond, at + beyond + 1, round(lateral - 0.5), round(lateral - 0.5) + 1)
    walls = (LocalBlock("wall", at, at, -8, near - 1, WALL_HEIGHT), LocalBlock("wall", at, at, far + 1, 8, WALL_HEIGHT))
    return Layout(rng.choice(list(AXES)), (gold, *walls))


def _draw_step_beside(rng: random.Random) -> Layout:
    """A one-block step starting at the front corner on one side, 6 or 7 blocks each way, with the gold on it 3 blocks in from the near
    edges: it is reached by climbing the step, and the shortest way there goes forward, sideways and up at once."""
    side = rng.choice((-1, 1))
    front, size = rng.randint(1, 2), rng.randint(6, 7)
    l0, l1 = sorted((side, side * size))
    gl = 3 if side > 0 else -4  # the gold's cells are 3 and 4 out to that side, so its centre is 3 blocks in from both side edges
    return Layout(rng.choice(list(AXES)), (LocalBlock("step", front, front + size - 1, l0, l1, STEP_HEIGHT), LocalBlock("gold", front + 2, front + 3, gl, gl + 1)))


def _draw_early_game(rng: random.Random) -> Layout:
    """2 or 3 trees of 4 to 6 logs, 4 to 9 blocks from the start (the first within 35 degrees of the view axis, the others up to 100 degrees
    to a side), and one outcrop of stone 2 or 3 high, 8 to 14 blocks away at up to 100 degrees to a side. Draws that overlap are rejected by the rule."""

    def around(distance: tuple[int, int], bearing: int) -> tuple[float, float]:
        d, theta = rng.randint(*distance), math.radians(rng.randint(-bearing, bearing))
        return d * math.cos(theta), d * math.sin(theta)

    radius = TREE_SPAN // 2
    trees = []
    for n in range(rng.choice(TREE_COUNTS)):
        ahead, left = around((4, 9), 35 if n == 0 else 100)
        a, left_cell = round(ahead), round(left)
        trees.append(LocalBlock("tree", a - radius, a + radius, left_cell - radius, left_cell + radius, rng.randint(*TREE_LOGS)))
    ahead, left = around((8, 14), 100)
    depth, width = rng.randint(2, 3), rng.randint(3, 4)
    a0, l0 = round(ahead - depth / 2), round(left - width / 2)
    outcrop = LocalBlock("outcrop", a0, a0 + depth - 1, l0, l0 + width - 1, rng.randint(*OUTCROP_HEIGHTS))
    return Layout(rng.choice(list(AXES)), (*trees, outcrop))


DRAWS: dict[str, Callable[[random.Random], Layout]] = {
    "gold": _draw_gold, "lava": _draw_lava, "lava_side": _draw_lava_side, "two_pools": _draw_two_pools,
    "cliff": _draw_cliff, "cliff_ledge": _draw_cliff_ledge, "search": _draw_search, "wall": _draw_wall, "doorway": _draw_doorway, "step_beside": _draw_step_beside,
    "early_game": _draw_early_game,
}


def render(scene: Scene) -> str:
    """The scene as text, one character per cell, trimmed to the placements: S start, G gold, L lava, W wall, P platform, o pit, s step,
    T tree trunk with , for its canopy, O outcrop."""
    kinds = (("P", "platform"), ("o", "pit"), ("s", "step"), (",", "tree"), ("O", "outcrop"), ("W", "wall"), ("L", "lava"), ("G", "gold"))
    cells = {c: ch for ch, kind in kinds for b in scene.of(kind) for c in b.rect.cells()}
    cells |= {b.trunk: "T" for b in scene.of("tree")}
    cells[scene.start.cell] = "S"
    xs, zs = [c[0] for c in cells], [c[1] for c in cells]
    pad = 2
    return "\n".join("".join(cells.get((x, z), ".") for x in range(min(xs) - pad, max(xs) + pad + 1)) for z in range(min(zs) - pad, max(zs) + pad + 1))
