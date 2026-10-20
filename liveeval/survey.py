"""Builds an area file for open sessions from the live world, using RCON block tests only.

    python -m liveeval survey --centre X Z [--radius 60] [--count 40] [--seed 0] [--name NAME] [--out FILE] [--y GUESS]

It walks outwards from a start near the centre, one waypoint at a time (see `liveeval/area.py` for the file). A waypoint is
- a 2 by 2 patch of plain surface blocks (`SURFACE_BLOCKS`) at one height, with air above it,
- with no water or lava within 2 cells of it,
- 10 to 25 blocks from the one before, no nearer than 6 to any other, with ground on the way that climbs at most one block a step and holds no fluid,
- chosen so that about half of them lie out of view of someone who has just arrived at the one before and faces the way they walked.
The selection is a pure function of a `Terrain`, so it is tested on fake terrain; `RconTerrain` answers from the live world with
`execute if block` and changes nothing but a forceload of the surveyed box, which is removed at the end.
"""

from __future__ import annotations

import argparse
import math
import random
import re
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "bench"))

from liveeval import area as area_file  # noqa: E402
from liveeval import run  # noqa: E402
from liveeval.area import SURFACE_BLOCKS, Area, Waypoint  # noqa: E402
from liveeval.scene import START_PITCH, VIEW_HALF_ANGLE, Pose, facing  # noqa: E402

FLUIDS = ("water", "lava")
MIN_HOP, MAX_HOP = 10.0, 25.0  # blocks between the centres of two waypoints in a row
MIN_SEPARATION = 6.0  # blocks between the centres of any two waypoints
DRY_RING = 2  # cells round the patch that must hold no fluid
CLEAR_ABOVE = 2  # blocks of air above the patch
MAX_STEP = 1  # the most the ground may rise or fall between neighbouring columns on the way
VIEW_MARGIN = 10  # degrees: an out-of-view waypoint is this far past the view's edge and an in-view one this far inside it
ATTEMPTS = 40  # candidates for the kind of waypoint wanted, then as many of the other kind
DEFAULT_RADIUS = 60
MAX_RADIUS = 100
SEARCH_RANGE = 40  # blocks up or down a column search goes before it gives up
START_REACH = 24  # blocks from the centre the start may be searched
LOAD_TRIES, LOAD_WAIT_S = 40, 0.5


class NoGround(Exception):
    """A column has no surface within the search range."""


class SurveyError(Exception):
    pass


class ChunkNotLoaded(Exception):
    pass


class Terrain(Protocol):
    def height(self, x: int, z: int) -> int:
        """The y of the highest block that is not air. Raises NoGround."""

    def block(self, x: int, y: int, z: int) -> str:
        """A name from SURFACE_BLOCKS or FLUIDS, or "other"."""

    def wet(self, x: int, y: int, z: int) -> bool:
        """Whether the block is water or lava."""

    def air(self, x: int, y: int, z: int) -> bool: ...


def bearing(dx: float, dz: float) -> float:
    """The yaw, in degrees, that looks along (dx, dz)."""
    return math.degrees(math.atan2(-dx, dz))


def turn_between(a: float, b: float) -> float:
    """The angle, 0 to 180 degrees, between two yaws."""
    return abs((a - b + 180) % 360 - 180)


def out_of_view(heading: float, here: tuple[float, float], there: tuple[float, float]) -> bool:
    return turn_between(heading, bearing(there[0] - here[0], there[1] - here[1])) > VIEW_HALF_ANGLE


def out_of_view_share(start: Pose, waypoints: list[Waypoint]) -> float:
    """The share of waypoints outside the view of someone who has just reached the one before (or stands at the start) facing the way they came."""
    here, heading, out = (start.x, start.z), float(start.yaw), 0
    for w in waypoints:
        out += out_of_view(heading, here, w.centre)
        heading = bearing(w.centre[0] - here[0], w.centre[1] - here[1])
        here = w.centre
    return out / len(waypoints) if waypoints else 0.0


def ring_and_patch(x: int, z: int) -> tuple[list[tuple[int, int]], list[tuple[int, int]]]:
    """(the four cells of the patch with corner x, z, the cells within DRY_RING of it)."""
    patch = [(x + dx, z + dz) for dz in (0, 1) for dx in (0, 1)]
    ring = [(cx, cz) for cx in range(x - DRY_RING, x + 2 + DRY_RING) for cz in range(z - DRY_RING, z + 2 + DRY_RING) if (cx, cz) not in patch]
    return patch, ring


def patch_at(terrain: Terrain, x: int, z: int) -> Waypoint | None:
    """The waypoint with corner x, z if it qualifies: one height, plain blocks, air above, dry all round. The cheapest tests go first."""
    patch, ring = ring_and_patch(x, z)
    try:
        heights = {terrain.height(cx, cz) for cx, cz in patch}
        if len(heights) != 1:
            return None
        (y,) = heights
        names = [terrain.block(cx, y, cz) for cx, cz in patch]
        if any(name not in SURFACE_BLOCKS for name in names):
            return None
        if not all(terrain.air(cx, y + up, cz) for cx, cz in patch for up in range(1, CLEAR_ABOVE + 1)):
            return None
        if any(terrain.wet(cx, terrain.height(cx, cz), cz) for cx, cz in ring):
            return None
    except NoGround:
        return None
    a, b, c, d = names
    return Waypoint(x, z, y, (a, b, c, d))


def walkable(terrain: Terrain, a: tuple[float, float], b: tuple[float, float]) -> bool:
    """A heuristic for the straight way from a to b: each column on it is dry, and the ground changes by at most MAX_STEP from one to the next."""
    steps = math.ceil(math.dist(a, b))
    columns: list[tuple[int, int]] = []
    for i in range(steps + 1):
        t = i / steps
        column = (math.floor(a[0] + (b[0] - a[0]) * t), math.floor(a[1] + (b[1] - a[1]) * t))
        if not columns or columns[-1] != column:
            columns.append(column)
    try:
        heights = [terrain.height(x, z) for x, z in columns]
        if any(abs(p - q) > MAX_STEP for p, q in zip(heights, heights[1:])):
            return False
        return not any(terrain.wet(x, h, z) for (x, z), h in zip(columns, heights))
    except NoGround:
        return False


@dataclass(frozen=True)
class Survey:
    start: Pose
    waypoints: list[Waypoint]

    @property
    def out_of_view_share(self) -> float:
        return out_of_view_share(self.start, self.waypoints)


def find_start(terrain: Terrain, centre: tuple[int, int], rng: random.Random, reach: int = START_REACH) -> Pose:
    """A start on the nearest qualifying patch to the centre, facing a random one of the four ways."""
    offsets = sorted(((dx, dz) for dx in range(-reach, reach + 1, 2) for dz in range(-reach, reach + 1, 2)), key=lambda o: (math.hypot(*o), o))
    for dx, dz in offsets:
        if (patch := patch_at(terrain, centre[0] + dx, centre[1] + dz)) is not None:
            return Pose(patch.x + 1.0, patch.y + 1.0, patch.z + 1.0, rng.choice((0, 90, 180, 270)), START_PITCH)
    raise SurveyError(f"no qualifying patch within {reach} blocks of {centre}")


def candidate(rng: random.Random, here: tuple[float, float], heading: float, want_out: bool) -> tuple[int, int]:
    """A patch corner 10 to 25 blocks from `here`, in or out of view of someone facing `heading`."""
    turn = rng.uniform(VIEW_HALF_ANGLE + VIEW_MARGIN, 180) if want_out else rng.uniform(0, VIEW_HALF_ANGLE - VIEW_MARGIN)
    fx, fz = facing(heading + rng.choice((-1, 1)) * turn)
    distance = rng.uniform(MIN_HOP + 0.5, MAX_HOP - 0.5)
    return round(here[0] + fx * distance) - 1, round(here[1] + fz * distance) - 1


def want_out_of_view(rng: random.Random, out: int, chosen: int) -> bool:
    """Aims for half: a coin toss while the share is between 40% and 60%, else whichever kind is short."""
    if chosen == 0 or 0.4 <= out / chosen <= 0.6:
        return rng.random() < 0.5
    return out / chosen < 0.4


def survey_waypoints(terrain: Terrain, start: Pose, count: int, rng: random.Random, bounds: tuple[int, int, int, int]) -> Survey:
    """Up to `count` waypoints in order from `start`, all inside `bounds` (x0, z0, x1, z1). Fewer when the terrain runs out of room."""
    chosen: list[Waypoint] = []
    here, heading, out = (start.x, start.z), float(start.yaw), 0
    x0, z0, x1, z1 = bounds
    while len(chosen) < count:
        wanted = want_out_of_view(rng, out, len(chosen))
        found = None
        for attempt in range(2 * ATTEMPTS):
            cx, cz = candidate(rng, here, heading, wanted if attempt < ATTEMPTS else not wanted)
            centre = (cx + 1.0, cz + 1.0)
            if not (x0 <= cx and cx + 1 <= x1 and z0 <= cz and cz + 1 <= z1):
                continue
            if not MIN_HOP <= math.dist(here, centre) <= MAX_HOP or any(math.dist(centre, w.centre) < MIN_SEPARATION for w in chosen):
                continue
            if (patch := patch_at(terrain, cx, cz)) is not None and walkable(terrain, here, centre):
                found = patch
                break
        if found is None:
            break
        out += out_of_view(heading, here, found.centre)
        heading = bearing(found.centre[0] - here[0], found.centre[1] - here[1])
        here = found.centre
        chosen.append(found)
    return Survey(start, chosen)


def block_test(rcon, x: int, y: int, z: int, block: str, sleep: Callable[[float], None] = time.sleep) -> bool:
    """Whether the block at x, y, z is `block` (a name without `minecraft:`), by `execute if block`. A chunk that is not loaded yet is waited for."""
    for _ in range(LOAD_TRIES):
        reply = rcon.command(f"execute if block {x} {y} {z} minecraft:{block}")
        if reply.startswith("Test passed"):
            return True
        if reply.startswith("Test failed"):
            return False
        if "not loaded" not in reply:
            raise SurveyError(f"unexpected reply to a block test at {x} {y} {z}: {reply[:120]!r}")
        sleep(LOAD_WAIT_S)
    raise ChunkNotLoaded(f"{x} {y} {z} stayed unloaded for {LOAD_TRIES * LOAD_WAIT_S:g} s")


class RconTerrain:
    """Terrain read from the live world with `execute if block`. Every answer is cached. A column search starts from the last surface found."""

    def __init__(self, rcon, y_guess: int, sleep: Callable[[float], None] = time.sleep) -> None:
        self.rcon, self.last_y, self.sleep = rcon, y_guess, sleep
        self.tests: dict[tuple[int, int, int, str], bool] = {}
        self.heights: dict[tuple[int, int], int] = {}
        self.commands = 0

    def test(self, x: int, y: int, z: int, block: str) -> bool:
        key = (x, y, z, block)
        if key not in self.tests:
            self.commands += 1
            self.tests[key] = block_test(self.rcon, x, y, z, block, self.sleep)
        return self.tests[key]

    def air(self, x: int, y: int, z: int) -> bool:
        return self.test(x, y, z, "air")

    def wet(self, x: int, y: int, z: int) -> bool:
        return any(self.test(x, y, z, fluid) for fluid in FLUIDS)

    def block(self, x: int, y: int, z: int) -> str:
        return next((name for name in (*SURFACE_BLOCKS, *FLUIDS) if self.test(x, y, z, name)), "other")

    def height(self, x: int, z: int) -> int:
        if (x, z) not in self.heights:
            self.heights[(x, z)] = self.last_y = self._search(x, z)
        return self.heights[(x, z)]

    def _search(self, x: int, z: int) -> int:
        y = self.last_y
        if self.air(x, y, z):
            while self.air(x, y - 1, z):
                y -= 1
                if self.last_y - y > SEARCH_RANGE:
                    raise NoGround(f"{x} {z}: air down to {y}")
            return y - 1
        while not self.air(x, y + 1, z):
            y += 1
            if y - self.last_y > SEARCH_RANGE:
                raise NoGround(f"{x} {z}: no air up to {y}")
        return y


def world_seed(rcon) -> int:
    reply = rcon.command("seed")
    match = re.search(r"-?\d+", reply)
    if match is None:
        raise SurveyError(f"no seed in the reply to `seed`: {reply[:120]!r}")
    return int(match.group())


def build_area(rcon, name: str, centre: tuple[int, int], radius: int, count: int, seed: int, y_guess: int) -> Area:
    """Surveys the world behind `rcon` and returns the area. The box is force-loaded for the survey and released at the end."""
    reach = max(radius, START_REACH) + area_file.FORCELOAD_MARGIN  # the start may lie outside the radius, and the area's box reaches past its waypoints
    box = (centre[0] - reach, centre[1] - reach, centre[0] + reach, centre[1] + reach)
    if area_file.near_arena(box):
        raise SurveyError(f"the area round {centre} with radius {radius} shares a chunk with the arena or its backup box, or with {area_file.ARENA_CLEARANCE} blocks round them: move --centre or shrink --radius")
    if area_file.forceload_chunks(box) > area_file.MAX_FORCELOAD_CHUNKS:
        raise SurveyError(f"--radius {radius} spans too many chunks for one forceload")
    rng = random.Random(seed)
    rcon.command("forceload add {} {} {} {}".format(*box))
    try:
        terrain = RconTerrain(rcon, y_guess)
        start = find_start(terrain, centre, rng)
        found = survey_waypoints(terrain, start, count, rng, (centre[0] - radius, centre[1] - radius, centre[0] + radius, centre[1] + radius))
        commands = terrain.commands
    finally:
        rcon.command("forceload remove {} {} {} {}".format(*box))
    if len(found.waypoints) < 2:
        raise SurveyError(f"only {len(found.waypoints)} waypoint(s) fit in {radius} blocks round {centre}: widen --radius or move --centre")
    info = {"centre": list(centre), "radius": radius, "rng_seed": seed, "requested": count, "out_of_view_share": round(found.out_of_view_share, 2), "block_tests": commands, "surveyed_at": time.strftime("%Y-%m-%dT%H:%M:%S")}
    return area_file.parse(Area(name, world_seed(rcon), found.start, tuple(found.waypoints), info).row())


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m liveeval survey", description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("--centre", nargs=2, type=int, required=True, metavar=("X", "Z"))
    parser.add_argument("--radius", type=int, default=DEFAULT_RADIUS, help=f"blocks round the centre the waypoints stay within (at most {MAX_RADIUS})")
    parser.add_argument("--count", type=int, default=40)
    parser.add_argument("--seed", type=int, default=0, help="seeds the choice of waypoints, so the same command on the same world gives the same list")
    parser.add_argument("--name", default="area")
    parser.add_argument("--y", type=int, default=75, help="a guess at the ground height near the centre; the column search starts there")
    parser.add_argument("--out", type=Path, help="default liveeval/areas/<name>.json")
    args = parser.parse_args(argv)
    if not 8 <= args.radius <= MAX_RADIUS:
        raise SystemExit(f"--radius must be 8 to {MAX_RADIUS}")
    out = args.out or Path(__file__).resolve().parent / "areas" / f"{args.name}.json"
    with run.arena_lock(), run.Rcon() as rcon:
        built = build_area(rcon, args.name, tuple(args.centre), args.radius, args.count, args.seed, args.y)
    area_file.save(built, out)
    share = built.survey["out_of_view_share"]
    print(f"{out}: {len(built.waypoints)} waypoints of {args.count} asked, {share:.0%} out of view, {built.survey['block_tests']} block tests, digest {built.digest}")
    if len(built.waypoints) < args.count:
        print(f"only {len(built.waypoints)} of {args.count} waypoints fit: widen --radius or move --centre", file=sys.stderr)
