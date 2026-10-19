"""A surveyed area for an open session: where the player starts, and an ordered list of waypoints where gold targets appear.

An area file (`liveeval/areas/<name>.json`) is written by `python -m liveeval survey` and read by `python -m liveeval session`:

    {"name": "near-spawn", "world_seed": 424242, "start": {"x": 1000.0, "y": 71.0, "z": 300.0, "yaw": 0},
     "waypoints": [{"x": 1010, "z": 312, "y": 70, "blocks": ["grass_block", "grass_block", "coarse_dirt", "grass_block"]}, ...],
     "survey": {...}}

A waypoint is a 2 by 2 patch of surface blocks. `x` and `z` name its lowest corner, `y` the layer the blocks sit on, and `blocks` the four names
in the order (x, z), (x+1, z), (x, z+1), (x+1, z+1). Only plain full blocks are allowed (`SURFACE_BLOCKS`): each has one state with air above, so
putting the name back restores it exactly. None falls under gravity (sand and gravel would, and a block update from the evaluator could drop
one that floats over a cave) and grass does not spread onto any of them (it would onto dirt, so a name put back could differ from the world). `survey` is informational and the session never reads it.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path

from liveeval.run import backup_corner
from liveeval.scene import ARENA_BOX, START_PITCH, Pose

SURFACE_BLOCKS = ("grass_block", "coarse_dirt", "podzol", "stone", "andesite", "diorite", "granite")  # none falls, and grass does not spread onto any
FORCELOAD_MARGIN = 8  # blocks round the waypoints that stay loaded for the whole session
MAX_FORCELOAD_CHUNKS = 256  # the game's limit for one forceload command
ARENA_CLEARANCE = 8  # blocks between the area and the arena box


class AreaError(ValueError):
    """The area file is not usable as it is written."""


@dataclass(frozen=True)
class Waypoint:
    x: int
    z: int
    y: int
    blocks: tuple[str, str, str, str]

    @property
    def cells(self) -> tuple[tuple[int, int, int], ...]:
        return ((self.x, self.y, self.z), (self.x + 1, self.y, self.z), (self.x, self.y, self.z + 1), (self.x + 1, self.y, self.z + 1))

    @property
    def centre(self) -> tuple[float, float]:
        return self.x + 1.0, self.z + 1.0

    def row(self) -> dict:
        return {"x": self.x, "z": self.z, "y": self.y, "blocks": list(self.blocks)}


@dataclass(frozen=True)
class Area:
    name: str
    world_seed: int
    start: Pose
    waypoints: tuple[Waypoint, ...]
    survey: dict = field(default_factory=dict)

    @property
    def box(self) -> tuple[int, int, int, int]:
        """x0, z0, x1, z1 of the blocks kept loaded: every waypoint cell and the start, with a margin."""
        xs = [x for w in self.waypoints for x, _, _ in w.cells] + [int(self.start.x)]
        zs = [z for w in self.waypoints for _, _, z in w.cells] + [int(self.start.z)]
        return min(xs) - FORCELOAD_MARGIN, min(zs) - FORCELOAD_MARGIN, max(xs) + FORCELOAD_MARGIN, max(zs) + FORCELOAD_MARGIN

    @property
    def digest(self) -> str:
        """Names the world and the waypoints, so a result says which list it was scored on."""
        return hashlib.sha256(json.dumps([self.world_seed, [w.row() for w in self.waypoints]], sort_keys=True).encode()).hexdigest()[:12]

    def row(self) -> dict:
        start = {"x": self.start.x, "y": self.start.y, "z": self.start.z, "yaw": self.start.yaw, "pitch": self.start.pitch}
        return {"name": self.name, "world_seed": self.world_seed, "start": start, "waypoints": [w.row() for w in self.waypoints], "survey": self.survey}


def forceload_chunks(box: tuple[int, int, int, int]) -> int:
    x0, z0, x1, z1 = box
    return ((x1 >> 4) - (x0 >> 4) + 1) * ((z1 >> 4) - (z0 >> 4) + 1)


def near_arena(box: tuple[int, int, int, int]) -> bool:
    """Whether the x0, z0, x1, z1 box shares a chunk with the arena box or its backup box, or with the ARENA_CLEARANCE blocks round either.
    Compared in chunks, because a forceload remove releases whole chunks: an area that shared one could release the arena's own forceload,
    which `run.restore_world` relies on after a crash."""
    x0, z0, x1, z1 = box
    for px0, _, pz0, px1, _, pz1 in (ARENA_BOX, backup_corner()):
        if _chunks_meet((x0, x1), (px0 - ARENA_CLEARANCE, px1 + ARENA_CLEARANCE)) and _chunks_meet((z0, z1), (pz0 - ARENA_CLEARANCE, pz1 + ARENA_CLEARANCE)):
            return True
    return False


def _chunks_meet(a: tuple[int, int], b: tuple[int, int]) -> bool:
    """Whether two block ranges, ends included, cover a common chunk row."""
    return a[0] >> 4 <= b[1] >> 4 and b[0] >> 4 <= a[1] >> 4


def _waypoint(data: dict) -> Waypoint:
    names = data["blocks"]
    if len(names) != 4 or any(n not in SURFACE_BLOCKS for n in names):
        raise AreaError(f"waypoint at {data['x']}, {data['z']}: four blocks from {', '.join(SURFACE_BLOCKS)} are needed, got {names}")
    a, b, c, d = names
    return Waypoint(int(data["x"]), int(data["z"]), int(data["y"]), (a, b, c, d))


def parse(data: dict) -> Area:
    """An Area from its file's JSON. Raises AreaError for a list too short to tour, blocks that are not plain, or an area too big or too near the arena."""
    start = data["start"]
    area = Area(
        name=data["name"],
        world_seed=int(data["world_seed"]),
        start=Pose(float(start["x"]), float(start["y"]), float(start["z"]), int(start["yaw"]), int(start.get("pitch", START_PITCH))),
        waypoints=tuple(_waypoint(w) for w in data["waypoints"]),
        survey=data.get("survey", {}),
    )
    if len(area.waypoints) < 2:
        raise AreaError("an area needs at least two waypoints, so every hop between targets is one that was surveyed")
    x0, z0, x1, z1 = area.box
    chunks = forceload_chunks(area.box)
    if chunks > MAX_FORCELOAD_CHUNKS:
        raise AreaError(f"the area spans {chunks} chunks, over the {MAX_FORCELOAD_CHUNKS} one forceload takes")
    if near_arena(area.box):
        raise AreaError(f"the area's box {area.box} shares a chunk with the arena {ARENA_BOX} or its backup box, or with {ARENA_CLEARANCE} blocks round them")
    return area


def load(path: Path) -> Area:
    return parse(json.loads(path.read_text()))


def save(area: Area, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(area.row(), indent=1) + "\n")
