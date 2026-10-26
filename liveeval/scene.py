"""Scenes for the live evaluator: a scene is data, and `Scene.from_seed(family, seed)` is deterministic.

A scene is a start pose, an objective and a list of block placements. The `cliff_ledge` family raises a stone platform (its edge
is a cliff), cuts a pit into it and puts the gold target beyond the pit, for the reach task (`liveeval/reach.py`). The `early_game`
family has no gold: it lays a grass floor with oak trees and a stone outcrop on it, for the tasks of `liveeval/early_game.py`. Every
scene fits the arena box, so the evaluator's save and restore of that box covers it.

Layouts are drawn in the start's own frame (cells ahead and to the left of the start cell) with the yaw a multiple
of 90 degrees, then rotated onto the world grid. Every draw comes from `random.Random("<family>:<seed>")`, which does not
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
START_PITCH = 5
START_HAZARD_CLEARANCE = 1.5  # blocks from the start point to the nearest hazard cell
GOAL_RADIUS = 2.0  # a path ends on a safe cell this close to the gold's centre (the evaluator's "reached" is 2.5)
VERTICAL_FOV = 90  # degrees, the client's `fov:0.5` in client/options.template.txt (the file stores (fov - 70) / 40)
ASPECT = 16 / 9
VIEW_HALF_ANGLE = math.degrees(math.atan(math.tan(math.radians(VERTICAL_FOV / 2)) * ASPECT))  # about 61 degrees to each side
MAX_DRAWS = 200

Kind = Literal["platform", "pit", "gold", "tree", "outcrop"]
FAMILIES = ("cliff_ledge", "early_game")
TARGETLESS = ("early_game",)  # families with no gold: the player is scored on what it makes, not on reaching a block (`liveeval/early_game.py`)
FLOORS = {"early_game": "grass_block"}  # cliff_ledge lays stone
STEP_HEIGHT = 1  # a jump clears it
LEDGE_PIT_DEPTH = 2  # walking off a drop of 2 costs no health (a jump in can), and a jump (1.25) cannot climb it, so the far row of the pit is a 1-high ledge
GROUND_AROUND_PIT = 5  # platform cells between a pit and the platform's edge, which is a drop of 4 that ends the run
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
    height: int = 1  # a platform or an outcrop is this many blocks high; a pit is this many blocks deep; a tree is this many logs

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
        commands += [fill(b.rect, gy, gy + b.height - 1, "stone") for b in self.of("outcrop")]
        for b in self.of("tree"):
            r, (cx, cz), top = b.rect, b.trunk, gy + b.height - 1
            canopy = (Rect(r.x0 + 1, r.z0, r.x1 - 1, r.z1), Rect(r.x0, r.z0 + 1, r.x1, r.z1 - 1))  # the 5 by 5 without its corners
            cap = (Rect(cx - 1, cz, cx + 1, cz), Rect(cx, cz - 1, cx, cz + 1))
            commands += [fill(c, y, y, LEAVES) for y in (top - 1, top) for c in canopy]
            commands += [fill(c, top + 1, top + 1, LEAVES) for c in cap]
            commands.append(fill(Rect(cx, cz, cx, cz), gy, top, "oak_log"))
        commands += [fill(b.rect, gy, gy, "gold_block") for b in self.of("gold")]
        return commands

    @property
    def digest(self) -> str:
        """Names the exact blocks, pose and objective, so a changed generator cannot pass for the old layout."""
        text = json.dumps([self.commands(), asdict(self.start), self.objective])
        return hashlib.sha256(text.encode()).hexdigest()[:12]

    @classmethod
    def from_seed(cls, family: str, seed: int) -> Scene:
        if family not in FAMILIES:
            raise ValueError(f"unknown family {family!r}, expected one of {FAMILIES}")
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
        hazard: set[tuple[int, int]] = set()
        if platform:
            bx0, _, bz0, bx1, _, bz1 = ARENA_BOX
            hazard |= {(x, z) for x in range(bx0, bx1 + 1) for z in range(bz0, bz1 + 1) if not platform.rect.contains(x, z)}
            hazard |= {c for b in pits for c in b.rect.cells()}
        blocked = {c for b in self.of("gold") + self.of("outcrop") for c in b.rect.cells()} | {b.trunk for b in self.of("tree")}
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
        """Whether the gold is inside the starting view."""
        return self.angle_to(*self.target) <= VIEW_HALF_ANGLE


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
    platform = scene.platform
    if platform and any(not platform.rect.overlaps(b.rect) or b.rect.x0 < platform.rect.x0 or b.rect.x1 > platform.rect.x1 or b.rect.z0 < platform.rect.z0 or b.rect.z1 > platform.rect.z1 for b in scene.of("pit")):
        found.append("pit leaves the platform")
    if platform and any(not platform.rect.contains(*c) for b in golds for c in b.rect.cells()):
        found.append("gold off the platform")
    if found:
        return found
    sx, sz = scene.start.cell
    if (sx, sz) in scene.grid.hazard or (sx, sz) in scene.grid.blocked:
        return ["the start is on a hazard or a block"]
    if scene.start.y != scene.ground_y:
        found.append("the start is not at ground level")
    if scene.grid.distance_to_hazard(scene.start.x, scene.start.z) < START_HAZARD_CLEARANCE:
        found.append(f"the start is closer than {START_HAZARD_CLEARANCE} blocks to a hazard")
    if scene.family not in TARGETLESS and scene.path_length() is None:
        found.append("the gold cannot be reached without touching a hazard")
    rule = FAMILY_RULES[scene.family](scene)
    return found + ([rule] if rule else [])


def _rule_cliff_ledge(s: Scene) -> str | None:
    ok = s.of("pit") and s.line_clearance() == 0 and s.can_leave_pits() and s.ground_around_pits() >= GROUND_AROUND_PIT and s.target_in_view()
    return None if ok else "needs a pit on the straight line that can be climbed out of, ground all round it and a visible gold"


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


FAMILY_RULES: dict[str, Callable[[Scene], str | None]] = {"cliff_ledge": _rule_cliff_ledge, "early_game": _rule_early_game}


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


DRAWS: dict[str, Callable[[random.Random], Layout]] = {"cliff_ledge": _draw_cliff_ledge, "early_game": _draw_early_game}
