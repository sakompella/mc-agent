"""The bench's task worlds: templates made from scored seeds, and the reset that copies one back between runs (#142, #144).

A task world is a second world on the set's server, `WORLD`, beside the main world, which stays the lobby. The telemetry plugin creates,
loads and unloads it (`/lamo world`, server-plugin/lamo-telemetry/README.md); this module copies folders while it is unloaded. So the
evaluator runs on the server host, as it does on server-box.

A template is a folder under `templates_dir()`: `<name>/world/` (the saved world) and `<name>/template.json` (`Template`). It is made once
per task by `build`: a seed is drawn, its world created, a start found that meets the task's `Criterion`s, the world spawn and the border set
there, the area round the start generated, and the world saved and copied. A reset (`reset`) checks the copy against the hash in
template.json, refuses a changed one, and replaces the world's folder with it. Chunks the run made outside the template come back the same
from the seed. Nothing here reaches the agent.
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
import math
import re
import shutil
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path

from liveeval import run_record, server_telemetry
from liveeval.run import SET, UnexpectedReply

WORLD = "bench_task"
KEY = f"minecraft:{WORLD}"
SKIPPED = frozenset({"session.lock", "uid.dat"})  # the server's lock, and the world's id, which the server makes anew when it is missing
BORDER = 16_000  # blocks wide, centred on the start: about 800 blocks past what a 15-minute run can reach (bench-design, section 2)
PREGENERATED = 128  # blocks round the start generated into the template, so the first frames do not wait for terrain
STEP = 4  # blocks between sampled columns
CANDIDATE_SPACING = 48
CANDIDATE_RADIUS = 240  # how far from the world spawn a start may be
LOAD_WAIT_S = 120.0


class TemplateChanged(Exception):
    """The template's files no longer hash to what template.json says, so runs on it would not be runs of the same task."""


def server_dir() -> Path:
    """The set's Paper directory, as `tools/mc.sh` lays it out: `$MC_SERVER_DIR/server`, where a local server's MC_SERVER_DIR is this
    checkout unless the set names one."""
    return Path(SET.settings.get("MC_SERVER_DIR", server_telemetry.REPO_ROOT)) / "server"


def templates_dir() -> Path:
    """`MC_BENCH_TEMPLATES`, else `bench-templates` beside the set's server directory, which on server-box every set shares."""
    configured = SET.settings.get("MC_BENCH_TEMPLATES")
    return Path(configured) if configured else server_dir().parent.parent / "bench-templates"


def tree_sha256(root: Path) -> str:
    """Of every file's path and bytes below `root`, in path order, except `SKIPPED`."""
    digest = hashlib.sha256()
    for path in sorted(path for path in root.rglob("*") if path.is_file() and path.name not in SKIPPED):
        digest.update(path.relative_to(root).as_posix().encode() + b"\0")
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def copy_world(source: Path, target: Path) -> None:
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(source, target, ignore=lambda _, names: [name for name in names if name in SKIPPED])


@dataclass(frozen=True)
class Template:
    name: str  # the task's name, or another for a held-out seed
    task: str
    seed: int
    start: tuple[int, int]  # x and z of the start column; the start stands on its top block
    sha256: str  # `tree_sha256` of the world folder
    built_at: str
    paper: str | None
    scan: dict  # what the criteria counted round the start

    @staticmethod
    def path(name: str, root: Path) -> Path:
        return root / name / "template.json"

    @classmethod
    def load(cls, name: str, root: Path) -> Template:
        path = cls.path(name, root)
        if not path.exists():
            raise SystemExit(f"no template {name} in {root}: make it with `python -m liveeval bench template {name}`")
        fields = json.loads(path.read_text())
        return cls(**fields | {"start": tuple(fields["start"])})

    def world(self, root: Path) -> Path:
        return root / self.name / "world"

    def save(self, root: Path) -> None:
        self.path(self.name, root).write_text(json.dumps(dataclasses.asdict(self), indent=2) + "\n")


def world_command(rcon, args: str) -> dict:
    return server_telemetry.command(rcon, f"world {args}")


def reset(rcon, template: Template, root: Path, server: Path) -> None:
    """Unloads the task world without saving, checks the template, copies it over the world's folder and loads it. The players must be out of
    the world first. Raises TemplateChanged, before anything is copied, when the template is not the one its record names."""
    world_command(rcon, f"unload {WORLD} discard")
    if (found := tree_sha256(template.world(root))) != template.sha256:
        raise TemplateChanged(f"template {template.name} hashes to {found[:12]}, its record says {template.sha256[:12]}: make it again")
    copy_world(template.world(root), server / WORLD)
    world_command(rcon, f"load {WORLD}")


def unload(rcon) -> None:
    world_command(rcon, f"unload {WORLD} discard")


def at(x: int, z: int, command: str, heightmap: str = "motion_blocking_no_leaves") -> str:
    """`command` run in the task world on top of column x z: `~ ~ ~` is the first free block over its top."""
    return f"execute in {KEY} positioned {x} 0 {z} positioned over {heightmap} run {command}"


def column_test(x: int, z: int, heightmap: str, tag: str) -> str:
    return f"execute in {KEY} positioned {x} 0 {z} positioned over {heightmap} if block ~ ~-1 ~ {tag}"


def passed(reply: str) -> bool:
    if reply.startswith("Test passed"):
        return True
    if reply.startswith("Test failed"):
        return False
    raise UnexpectedReply(f"not a test result: {reply[:200]}")


@dataclass(frozen=True)
class Surface:
    """How many sampled columns within `within` blocks of the start have a `tag` block on top, seen through `heightmap`."""

    label: str
    tag: str
    heightmap: str
    within: int
    at_least: int = 1
    at_most: int | None = None

    def met(self, count: int) -> bool:
        return count >= self.at_least and (self.at_most is None or count <= self.at_most)


@dataclass(frozen=True)
class Bell:
    """The nearest village bell lies `nearest` to `farthest` blocks from the start, and beyond what the server sends a client from there, so
    it cannot be seen from the start."""

    label: str
    nearest: int
    farthest: int


Criterion = Surface | Bell

LEAVES = ("#minecraft:leaves", "motion_blocking")
WATER = ("minecraft:water", "motion_blocking")
STONE = ("#minecraft:base_stone_overworld", "motion_blocking_no_leaves")
GRASS = ("minecraft:grass_block", "motion_blocking")
STANDABLE = Surface("standable", "#minecraft:dirt", "motion_blocking", 0)  # open sky over dirt or grass at the start itself


def columns(radius: int, step: int = STEP) -> list[tuple[int, int]]:
    """Offsets of the sampled columns within `radius`, the start first."""
    span = range(-radius - radius % step, radius + 1, step)
    return sorted(((dx, dz) for dx in span for dz in span if dx * dx + dz * dz <= radius * radius), key=lambda offset: math.hypot(*offset))


def counts(surfaces: Iterable[Surface], present: Callable[[int, int, str, str], bool]) -> dict[str, int]:
    """Each surface's count round the start, with `present(dx, dz, tag, heightmap)` asked once per column and kind of block."""
    surfaces = list(surfaces)
    kinds = {(surface.tag, surface.heightmap) for surface in surfaces}
    reach = max((surface.within for surface in surfaces), default=0)
    seen = {(dx, dz, *kind): present(dx, dz, *kind) for dx, dz in columns(reach) for kind in kinds}
    return {surface.label: sum(found for (dx, dz, tag, heightmap), found in seen.items() if (tag, heightmap) == (surface.tag, surface.heightmap) and dx * dx + dz * dz <= surface.within**2) for surface in surfaces}


LOCATED = re.compile(r"is at \[(-?\d+), [^,]+, (-?\d+)\]")


VILLAGE_REACH = 80  # blocks from a village's located point to the farthest of its buildings, its bell among them


def located(reply: str, what: str) -> tuple[int, int] | None:
    if found := LOCATED.search(reply):
        return int(found.group(1)), int(found.group(2))
    if "Could not find" in reply:
        return None
    raise UnexpectedReply(f"locate {what}: {reply[:200]}")


def bell_distance(rcon, x: int, z: int, bell: Bell) -> float | None:
    """From x z to the nearest village bell (a `minecraft:meeting` point of interest), or None when no village can hold one in `bell`'s
    range. The nearest village's chunks are generated first: a point of interest is known only in generated chunks, and `locate poi` looks
    no farther than 256 blocks, so it is asked from the start and from the village."""
    village = located(rcon.command(f"execute in {KEY} positioned {x} 64 {z} run locate structure #minecraft:village"), "village")
    if village is None or not bell.nearest - VILLAGE_REACH <= math.dist((x, z), village) <= bell.farthest + VILLAGE_REACH:
        return None
    forceload(rcon, *village, VILLAGE_REACH)
    try:
        bells = [located(rcon.command(f"execute in {KEY} positioned {px} 64 {pz} run locate poi minecraft:meeting"), "bell") for px, pz in ((x, z), village)]
    finally:
        release(rcon)
    return min((math.dist((x, z), found) for found in bells if found is not None), default=None)


def sight(server: Path) -> int:
    """How far from a player the server sends chunks: its view distance and the chunk the player stands in, in blocks."""
    properties = dict(line.split("=", 1) for line in (server / "server.properties").read_text().splitlines() if "=" in line and not line.startswith("#"))
    return (int(properties.get("view-distance", "10")) + 1) * 16


def candidates(spawn: tuple[int, int], radius: int = CANDIDATE_RADIUS, spacing: int = CANDIDATE_SPACING) -> list[tuple[int, int]]:
    """Possible starts on a grid round the world spawn, nearest first."""
    return [(spawn[0] + dx, spawn[1] + dz) for dx, dz in columns(radius, spacing)]


FORCELOAD_TILE = 128  # blocks a side: at most 9 by 9 chunks, under the 256 one `forceload add` takes


def tiles(x0: int, z0: int, x1: int, z1: int, size: int = FORCELOAD_TILE) -> list[tuple[int, int, int, int]]:
    """The area x0 z0 to x1 z1, ends included, cut into squares of at most `size` blocks a side."""
    return [(tx, tz, min(tx + size - 1, x1), min(tz + size - 1, z1)) for tx in range(x0, x1 + 1, size) for tz in range(z0, z1 + 1, size)]


def forceload(rcon, x: int, z: int, radius: int, sleep: Callable[[float], None] = time.sleep, clock: Callable[[], float] = time.monotonic) -> None:
    """Force-loads the square of `radius` round x z in the task world, and waits until its corners are loaded."""
    for x0, z0, x1, z1 in tiles(x - radius, z - radius, x + radius, z + radius):
        reply = rcon.command(f"execute in {KEY} run forceload add {x0} {z0} {x1} {z1}")
        if not reply.startswith(("Marked", "No chunks were marked")):
            raise UnexpectedReply(f"forceload {x0} {z0} {x1} {z1}: {reply[:200]}")
    corners = [(x + sx * radius, z + sz * radius) for sx in (-1, 1) for sz in (-1, 1)]
    deadline = clock() + LOAD_WAIT_S
    while not all(passed(rcon.command(f"execute in {KEY} if loaded {cx} 0 {cz}")) for cx, cz in corners):
        if clock() > deadline:
            raise UnexpectedReply(f"the chunks round {x} {z} did not load in {LOAD_WAIT_S:g} s")
        sleep(0.5)


def release(rcon) -> None:
    rcon.command(f"execute in {KEY} run forceload remove all")


def scan(rcon, x: int, z: int, criteria: tuple[Criterion, ...], sight_blocks: int) -> dict | None:
    """What the criteria found with x z as the start, or None when one is not met. A bell must also lie beyond `sight_blocks` (`sight`).
    Bells are asked first: a start too far from any village is ruled out before anything is loaded."""
    found: dict[str, float | int | None] = {}
    for bell in (criterion for criterion in criteria if isinstance(criterion, Bell)):
        distance = bell_distance(rcon, x, z, bell)
        if distance is None or not max(bell.nearest, sight_blocks + 1) <= distance <= bell.farthest:
            return None
        found[bell.label], found["sight"] = round(distance), sight_blocks
    surfaces = [STANDABLE, *(criterion for criterion in criteria if isinstance(criterion, Surface))]
    forceload(rcon, x, z, max(surface.within for surface in surfaces) + 16)
    try:
        if not passed(rcon.command(column_test(x, z, STANDABLE.heightmap, STANDABLE.tag))):
            return None
        counted = counts(surfaces, lambda dx, dz, tag, heightmap: passed(rcon.command(column_test(x + dx, z + dz, heightmap, tag))))
    finally:
        release(rcon)
    return found | counted if all(surface.met(counted[surface.label]) for surface in surfaces) else None


def find_start(rcon, spawn: tuple[int, int], criteria: tuple[Criterion, ...], tries: int, sight_blocks: int) -> tuple[tuple[int, int], dict] | None:
    for x, z in candidates(spawn)[:tries]:
        if (found := scan(rcon, x, z, criteria, sight_blocks)) is not None:
            return (x, z), found
    return None


def settle_template(rcon, start: tuple[int, int]) -> None:
    """What every task world holds from its template on: the world spawn on the start, the border round it, fixed weather, the area round
    the start generated."""
    x, z = start
    for command in (
        at(x, z, "setworldspawn ~ ~ ~"),
        f"execute in {KEY} run worldborder center {x} {z}",
        f"execute in {KEY} run worldborder set {BORDER}",
        f"execute in {KEY} run gamerule advance_weather false",
        f"execute in {KEY} run weather clear",
    ):
        rcon.command(command)
    forceload(rcon, x, z, PREGENERATED)
    release(rcon)


def build(rcon, name: str, task: str, criteria: tuple[Criterion, ...], seeds: Iterable[int], root: Path, server: Path, paper: str | None, tries: int, log: Callable[[str], None]) -> Template:
    """Draws worlds from `seeds` until one has a start that meets `criteria`, and saves it as template `name`. Every seed tried is a line
    in `root/scan.jsonl`."""
    for seed in seeds:
        spawn = world_command(rcon, f"create {WORLD} {seed}")["spawn"]
        found = find_start(rcon, (spawn["x"], spawn["z"]), criteria, tries, sight(server))
        with (root / "scan.jsonl").open("a") as scanned:
            scanned.write(json.dumps({"template": name, "task": task, "seed": seed, "spawn": spawn, "start": found and found[0], "scan": found and found[1], "at": run_record.utc_now()}) + "\n")
        if found is None:
            log(f"seed {seed}: no start within {CANDIDATE_RADIUS} blocks of the spawn meets the criteria")
            world_command(rcon, f"unload {WORLD} discard")
            continue
        start, report = found
        log(f"seed {seed}: start {start[0]} {start[1]}, {report}")
        settle_template(rcon, start)
        world_command(rcon, f"unload {WORLD} save")
        (root / name).mkdir(parents=True, exist_ok=True)
        copy_world(server / WORLD, root / name / "world")
        template = Template(name=name, task=task, seed=seed, start=start, sha256=tree_sha256(root / name / "world"), built_at=run_record.utc_now(), paper=paper, scan=report)
        template.save(root)
        return template
    raise SystemExit(f"no seed met the criteria of {task}")
