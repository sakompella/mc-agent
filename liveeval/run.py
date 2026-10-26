"""The live evaluator's shared parts: the selected set, the arena lock, the world backup, the player's spawnpoint and the run ids, with RCON.
The model never sees any of this.

    python -m liveeval early_game:<seed> --task table|pickaxe [--human human_a]   (make a crafting table or a stone pickaxe, see early_game.py)
    python -m liveeval cliff_ledge:<seed> --task reach [--stall-seconds N]   (walk to the gold block, see reach.py)
    python -m liveeval ... [--message-at SECONDS:TEXT]... [--kill-at SECONDS]   (a user message or a kill mid-run, see interventions.py)
    python -m liveeval restore
    python -m liveeval bench T3:<run seed> | template T3 | tasks | restore | report   (the bench tasks on natural terrain, see bench.py)
    python -m liveeval spatial build|ask|relabel|report   (the offline spatial probe, see spatial.py)
    python -m liveeval history [TASK]   (a task's runs by agent version, from their run.json; see run_record.py)
    python -m liveeval backfill-run-records   (one-off: run.json for runs from before it, see backfill.py)
    python -m liveeval export-harbor RUN_DIR... --out JOB_DIR   (the runs as a Harbor job, see harbor_export.py)
    python -m liveeval --set NAME ...   (any of the above on set NAME: its RCON, player, bridge, telemetry and arena lock; see __main__.py)

Each run gets a directory, logs/runs/<run-id>/, with result.json and run.json.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import math
import os
import re
import sys
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "bench"))
import site_env  # noqa: E402
from rcon import Rcon  # noqa: E402

from liveeval import pause  # noqa: E402
from liveeval.scene import ARENA_BOX, PARK_CELL, TARGETLESS, Pose, Scene  # noqa: E402

PLAYED = (*TARGETLESS, "cliff_ledge")  # the families played live: early_game with its tasks, cliff_ledge with the reach task (reach.py)

ROOT = Path(__file__).resolve().parent.parent
SET = site_env.selected()  # LAMO_SET; Rcon and the telemetry fetch read the same set's settings
PLAYER = SET.player
SPAWN_POSE = "900.5 77 101.5 0 5"  # where the player is left after a run
PARK_POSE = f"{PARK_CELL[0] + 0.5:g} 77 {PARK_CELL[1] + 0.5:g} 0 5"  # where it waits while a scene is built, so nothing is built on it
MAX_BURN_WAIT_S = 12
STOP_GRACE_S = 10.0  # how long a terminated agent may take to exit before it is killed
Box = tuple[int, int, int, int, int, int]  # x0 y0 z0 x1 y1 z1, ends included
BOX: Box = ARENA_BOX  # every block the scenes touch
CLONE_LIMIT = 32768  # blocks one clone or fill takes in vanilla
BACKUP_DX = 2000  # far enough east that the copy shades nothing near the arena
BACKUP_Y = 200  # open sky there, so the copy overwrites no terrain


def set_dirs(name: str) -> tuple[Path, Path]:
    """Where a set keeps its arena lock and inventory record, and its world and spawnpoint records. The default set keeps the places from before
    sets; another set has its own, so a run on one set never restores or waits for another's arena."""
    if name == site_env.DEFAULT_SET:
        return ROOT / "run", ROOT / "logs" / "agent"
    return ROOT / "run" / "sets" / name, ROOT / "logs" / "agent" / "sets" / name


SET_RUN_DIR, LOG_DIR = set_dirs(SET.name)
RUNS_DIR = ROOT / "logs" / "runs"
CHANGES = LOG_DIR / "live_world_changes.json"
RESPAWN_RECORD = LOG_DIR / "live_respawn.json"  # the player's spawnpoint from before a run moved it
INVENTORY_RECORD = SET_RUN_DIR / "inventory-check.json"
ARENA_LOCK = SET_RUN_DIR / "arena.lock"
WORLD_SETTINGS = ("time set noon", "weather clear", "difficulty peaceful")  # the world a task starts in, and is left in


class RunFailed(Exception):
    """The run did not produce a score for a reason on the agent's side, such as a crash or missing run records."""


class PlayerOffline(Exception):
    """The player was not on the server during the run, for example after the client's machine slept. The run says nothing about the agent."""


def read_position(rcon: Rcon, player: str = PLAYER) -> tuple[float, float, float]:
    reply = rcon.command(f"data get entity {player} Pos")
    numbers = re.findall(r"-?\d+\.\d+", reply)
    if len(numbers) != 3:
        raise PlayerOffline(f"no position for {player}: {reply[:200]}")
    x, y, z = map(float, numbers)
    return x, y, z


RATE_LIMITED = re.compile(r"^(429|529)\b|\bHTTP (429|529)\b|rate_limit_error|overloaded_error")
RATE_LIMIT_WAIT_S = (120, 900)  # first wait and cap after a run the agent's model service rate-limited; each wait doubles


def result_status(result: dict) -> str:
    """`rate-limited` for a run that is not a valid score, because a model call got a refusal as its answer, the agent ended it as
    rate-limited (paused for its whole bound) or it ended during a wait that never resumed; else `ok`. Refusals waited out while the game
    was frozen leave a run valid."""
    return "rate-limited" if (result.get("rate_limited_calls") or 0) > 0 or result.get("agent_outcome") == "rate-limited" or result.get("unresumed_wait") else "ok"


def retry_rate_limited(attempt: Callable[[], dict], retries: int, sleep: Callable[[float], None] = time.sleep, log: Callable[[str], None] = lambda text: print(text, file=sys.stderr, flush=True)) -> dict:
    """Runs `attempt`, and while its result is rate-limited (`result_status`) and retries are left, waits (2 minutes, doubling
    up to 15) and runs it again. Returns the last result; the rate-limited ones stay in their run directories."""
    result, wait = attempt(), RATE_LIMIT_WAIT_S[0]
    for _ in range(retries):
        if result_status(result) != "rate-limited":
            break
        log(f"rate-limited ({result.get('rate_limited_calls')} refused model calls, {result['run_dir']}): running it again in {wait / 60:g} min")
        sleep(wait)
        result, wait = attempt(), min(wait * 2, RATE_LIMIT_WAIT_S[1])
    return result


def backup_corner(box: Box = BOX) -> Box:
    """The backup box: same size as the test box, BACKUP_DX blocks east and up at BACKUP_Y, so it never shades the arena."""
    x0, y0, z0, x1, y1, z1 = box
    return x0 + BACKUP_DX, BACKUP_Y, z0, x1 + BACKUP_DX, BACKUP_Y + y1 - y0, z1


def slabs(box: Box, limit: int | None = None) -> Iterator[Box]:
    """`box` cut into runs of whole layers, none over `limit` blocks (CLONE_LIMIT), which is all one clone or fill takes. Raises ValueError for a
    single layer over it."""
    limit = CLONE_LIMIT if limit is None else limit
    x0, y0, z0, x1, y1, z1 = box
    layer = (x1 - x0 + 1) * (z1 - z0 + 1)
    if layer > limit:
        raise ValueError(f"a layer of {layer} blocks is over the {limit} one clone takes")
    rows = limit // layer
    for y in range(y0, y1 + 1, rows):
        yield x0, y, z0, x1, min(y + rows - 1, y1), z1


def in_backup(slab: Box, region: Box) -> Box:
    """Where the part `slab` of `region` is kept: the shift that takes `region` to `backup_corner(region)`."""
    x0, y0, z0, x1, y1, z1 = slab
    dy = BACKUP_Y - region[1]
    return x0 + BACKUP_DX, y0 + dy, z0, x1 + BACKUP_DX, y1 + dy, z1


def contains(box: Box, x: float, y: float, z: float) -> bool:
    """Whether the block that holds the point is in `box`."""
    x0, y0, z0, x1, y1, z1 = box
    return x0 <= math.floor(x) <= x1 and y0 <= math.floor(y) <= y1 and z0 <= math.floor(z) <= z1


def clone_command(source: Box, target: Box) -> str:
    return f"clone {' '.join(map(str, source))} {' '.join(map(str, target[:3]))}"


SHELL_BLOCK = "minecraft:bedrock"  # nothing moves it: no fluid flows into it, no gravity, no decay
NO_BLOCK_CHANGED = "No blocks were filled"  # vanilla's reply to a fill whose blocks already match; for a shell face that is the wanted state


def shell_faces(box: Box) -> list[Box]:
    """The six faces of a one-block-thick shell round `box`: the blocks that touch it. The edges and corners are left out, because nothing flows
    or falls through them."""
    x0, y0, z0, x1, y1, z1 = box
    return [
        (x0, y0 - 1, z0, x1, y0 - 1, z1),
        (x0, y1 + 1, z0, x1, y1 + 1, z1),
        (x0 - 1, y0, z0, x0 - 1, y1, z1),
        (x1 + 1, y0, z0, x1 + 1, y1, z1),
        (x0, y0, z0 - 1, x1, y1, z0 - 1),
        (x0, y0, z1 + 1, x1, y1, z1 + 1),
    ]


def command_succeeded(rcon: Rcon, command: str, *accepted: str) -> None:
    """Raises UnexpectedReply unless the reply holds one of the `accepted` texts."""
    reply = rcon.command(command)
    if not any(text in reply for text in accepted):
        raise UnexpectedReply(f"`{command}` did not work: {reply[:200]}")


def clone(rcon: Rcon, source: Box, target: Box) -> None:
    """Raises UnexpectedReply when the server did not clone, so a failed copy is never taken for a backup, or for a restore that may delete the record."""
    command_succeeded(rcon, clone_command(source, target), "Successfully cloned")


def save_world(rcon: Rcon, *, region: Box = BOX, shell: bool = False, inventory_check: bool = False) -> None:
    """Copy `region` to the far backup box, then record that, so `restore` is exact.

    The record is written first, marked `"saving"`, before the forceloads and the shell it tells a restore to take down, so a save that dies
    anywhere (a refused clone, Ctrl-C, a crash) can always be cleaned up. A restore of a `"saving"` record only clears the backup and the shell:
    the backup is not complete, so it is never copied over the region. The mark is dropped once the last clone has worked.

    A record already on disk means an earlier run died with the scene still built. Its backup is the real arena, so it goes back first.
    Otherwise the scene would be copied over the backup and become the arena for good. The record names the region, so a restore puts back
    whatever region was saved, not the one the restoring run would use.

    With `shell`, SHELL_BLOCK walls the backup box in on all six faces before the clone, so sand and gravel cannot fall out of the copy and water
    or lava cannot flow out of it for the whole run. The shell and its forceloaded chunks go with the record, and a restore removes them. It does
    not stop leaves decaying inside the copy. Only the early-game region needs it: the arena box is made, not natural, and a shell would change
    the commands of every other run.
    """
    restore_world(rcon, inventory_check=inventory_check)
    record = {"box": region, "backup_dx": BACKUP_DX, **({"shell": True} if shell else {})}
    write_atomic(CHANGES, json.dumps({**record, "saving": True}))
    x0, _, z0, x1, _, z1 = region
    rcon.command(f"forceload add {x0} {z0} {x1} {z1}")
    rcon.command("forceload add {} {} {} {}".format(*backup_chunks(region, shell)))
    if shell:
        for face in shell_faces(backup_corner(region)):
            command_succeeded(rcon, f"fill {' '.join(map(str, face))} {SHELL_BLOCK}", "Successfully filled", NO_BLOCK_CHANGED)
    for slab in slabs(region):
        clone(rcon, slab, in_backup(slab, region))
    write_atomic(CHANGES, json.dumps(record))


def backup_chunks(region: Box, shell: bool) -> tuple[int, int, int, int]:
    """x0 z0 x1 z1 of what is forceloaded round the backup: the backup box, and its shell when there is one."""
    bx0, _, bz0, bx1, _, bz1 = backup_corner(region)
    pad = 1 if shell else 0
    return bx0 - pad, bz0 - pad, bx1 + pad, bz1 + pad


def restore_world(rcon: Rcon, *, inventory_check: bool = False) -> None:
    """Put the saved region back and clear the backup, then the recorded spawnpoint. Does nothing to the region when no backup is recorded, so it never
    copies air over the arena. Only the inventory check may restore while its record exists; it owns the item/arena recovery order."""
    if INVENTORY_RECORD.exists() and not inventory_check:
        raise RunFailed("inventory check needs recovery; run python tools/inventory_check.py --restore first")
    try:
        restore_box(rcon)
    finally:
        restore_respawn(rcon)


def restore_box(rcon: Rcon) -> None:
    """Clone the region back, and only then clear the backup and drop the record. A clone that fails raises before that, so the record and the
    backup stay for the next restore. A record still marked `"saving"` means the backup never finished, so the region was never changed and
    nothing is cloned back; what the save built (backup, shell, forceloads) is taken down all the same, and doing so again is harmless. A
    record marked `"frozen"` is from a run that died while the agent waited out a rate limit: the server is unfrozen first."""
    if not CHANGES.exists():
        return
    record = json.loads(CHANGES.read_text())
    if "box" not in record:
        raise RunFailed(f"{CHANGES} names no region, so it is from a build older than regions: check the arena, then delete the file")
    if record.get("frozen"):
        rcon.command(pause.UNFREEZE)
    region: Box = tuple(record["box"])
    shell = record.get("shell", False)  # only an early-game record has one
    x0, y0, z0, x1, y1, z1 = region
    bx0, bz0, bx1, bz1 = backup_chunks(region, shell)
    if not record.get("saving"):
        rcon.command(f"kill @e[type=minecraft:item,x={x0},y={y0},z={z0},dx={x1 - x0 + 1},dy={y1 - y0 + 1},dz={z1 - z0 + 1}]")  # drops a run left on the floor
        for slab in slabs(region):
            clone(rcon, in_backup(slab, region), slab)
    for slab in reversed(list(slabs(region))):  # top first: clearing a slab takes away what holds the one above, so sand or water there could start to fall or flow
        rcon.command(f"fill {' '.join(map(str, in_backup(slab, region)))} air")
    if shell:
        for face in shell_faces(backup_corner(region)):
            rcon.command(f"fill {' '.join(map(str, face))} air")
    rcon.command(f"forceload remove {bx0} {bz0} {bx1} {bz1}")
    rcon.command(f"forceload remove {x0} {z0} {x1} {z1}")
    CHANGES.unlink(missing_ok=True)


def mark_frozen(path: Path, frozen: bool) -> None:
    """Puts `"frozen": true` into the world-change record at `path`, or takes it out, so a restore unfreezes a server a dead run left frozen."""
    record = {key: value for key, value in json.loads(path.read_text()).items() if key != "frozen"}
    write_atomic(path, json.dumps({**record, "frozen": True} if frozen else record))


def write_atomic(path: Path, text: str) -> None:
    """The file holds either its old text or the new, never half: a crash during a write leaves the record that was there."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w") as out:
        out.write(text)
        out.flush()
        os.fsync(out.fileno())
    os.replace(temporary, path)


class UnexpectedReply(Exception):
    """The server answered a command with text this evaluator does not know, so it cannot tell whether the command worked."""


OVERWORLD = "minecraft:overworld"


@dataclass(frozen=True)
class Respawn:
    """Where a player comes back after a death: a block, the facing and the dimension. Java has no command to clear a spawnpoint, so "none" is the world spawn.
    The record names its player, so a restore puts the spawnpoint back on whoever a run moved it for."""

    x: int
    y: int
    z: int
    yaw: float
    pitch: float
    dimension: str = OVERWORLD
    player: str = PLAYER

    @classmethod
    def of(cls, x: float, y: float, z: float, yaw: float, pitch: float, player: str = PLAYER) -> Respawn:
        return cls(math.floor(x), math.floor(y), math.floor(z), yaw, pitch, player=player)

    @classmethod
    def at(cls, pose: Pose, player: str = PLAYER) -> Respawn:
        return cls.of(pose.x, pose.y, pose.z, pose.yaw, pose.pitch, player)

    def command(self) -> str:
        command = f"spawnpoint {self.player} {self.x} {self.y} {self.z} {self.yaw:g} {self.pitch:g}"
        return command if self.dimension == OVERWORLD else f"execute in {self.dimension} run {command}"


WORLD_SPAWN = Respawn.of(*map(float, SPAWN_POSE.split()))
NUMBER = r"(-?[\d.]+(?:[eE][-+]?\d+)?)"
DATA = "has the following entity data: "
RESPAWN_FIELDS = {
    "pos": re.compile(r"\[I; (-?\d+), (-?\d+), (-?\d+)\]"),
    "yaw": re.compile(rf"{NUMBER}f"),
    "pitch": re.compile(rf"{NUMBER}f"),
    "dimension": re.compile(r'"([^"]+)"'),
}


def read_respawn_field(rcon: Rcon, field: str, player: str = PLAYER) -> re.Match[str] | None:
    """One field of the player's `respawn` data, None when the server finds nothing there. Raises PlayerOffline when the player is not on the
    server and UnexpectedReply for any other reply that is not that field."""
    reply = rcon.command(f"data get entity {player} respawn.{field}")
    if "No entity was found" in reply:
        raise PlayerOffline(f"no spawnpoint for {player}: {reply[:200]}")
    if "Found no elements matching" in reply:
        return None
    match = RESPAWN_FIELDS[field].fullmatch(reply.strip().partition(DATA)[2])
    if not match:
        raise UnexpectedReply(f"the spawnpoint {field} of {player} is not in this reply: {reply[:200]}")
    return match


def read_respawn(rcon: Rcon, player: str = PLAYER) -> Respawn | None:
    """The player's spawnpoint from its `respawn` data (Minecraft 1.21.5 and later), None when it has none. One query per field, because the server
    shortens the whole compound with `...` and drops the fields at its end. Raises PlayerOffline when the player is not on the server and
    UnexpectedReply for any other reply that is not that data."""
    pos = read_respawn_field(rcon, "pos", player)
    if pos is None:
        return None
    fields = {field: read_respawn_field(rcon, field, player) for field in ("yaw", "pitch", "dimension")}
    if missing := [field for field, match in fields.items() if match is None]:
        raise UnexpectedReply(f"the spawnpoint of {player} has a position but no {', '.join(missing)}")
    yaw, pitch, dimension = fields.values()
    x, y, z = map(int, pos.groups())
    return Respawn(x, y, z, float(yaw.group(1)), float(pitch.group(1)), dimension.group(1), player)


def send_respawn(rcon: Rcon, respawn: Respawn) -> bool:
    """Sets the spawnpoint. False when the player is offline. Raises UnexpectedReply when the server says anything else than that it was set."""
    reply = rcon.command(respawn.command())
    if "Set spawn point to" in reply:
        return True
    if "No player was found" in reply:
        return False
    raise UnexpectedReply(f"{respawn.command()!r} was not taken: {reply[:200]}")


def respawn_record(player: str) -> Path:
    """Where `player`'s spawnpoint from before a run is kept. The real player's is `RESPAWN_RECORD`; each other player has a file beside it, so
    one player's record never stands in for another's."""
    if player == PLAYER:
        return RESPAWN_RECORD
    return RESPAWN_RECORD.with_name(f"{RESPAWN_RECORD.stem}_{player}{RESPAWN_RECORD.suffix}")


def set_respawn(rcon: Rcon, pose: Pose, player: str = PLAYER, dimension: str = OVERWORLD) -> None:
    """The player respawns at `pose` until `restore_respawn`. The spawnpoint it had is recorded first. A record of that player already on disk is the
    real one (an earlier run died before putting it back), so it is kept."""
    record = respawn_record(player)
    if not record.exists():
        write_atomic(record, json.dumps(asdict(read_respawn(rcon, player) or replace(WORLD_SPAWN, player=player))))
    if not send_respawn(rcon, replace(Respawn.at(pose, player), dimension=dimension)):
        raise PlayerOffline(f"{player} left before its spawnpoint was set")


def restore_respawn(rcon: Rcon, player: str = PLAYER, *, forget_if_offline: bool = False) -> None:
    """Puts the player's recorded spawnpoint back and clears the record once the server says it is set. Does nothing without a record. A player who
    is offline cannot take it, so the record stays and the next restore tries again, unless `forget_if_offline`: then the record is dropped and the
    player keeps the scene's spawnpoint, which is harmless for a throwaway test name. The record also stays when the reply is not understood
    (UnexpectedReply)."""
    record = respawn_record(player)
    if not record.exists():
        return
    respawn = Respawn(**json.loads(record.read_text()))
    if not send_respawn(rcon, respawn):
        if not forget_if_offline:
            print(f"{player} is offline; its spawnpoint is still the scene's. The next restore puts it back.", file=sys.stderr)
            return
        print(f"{player} is offline; it keeps the scene's spawnpoint, and its record is dropped.", file=sys.stderr)
    record.unlink()


@contextmanager
def arena_lock(path: Path | None = None) -> Iterator[None]:
    """Exclusive flock on the arena (`ARENA_LOCK` unless `path` is given), so concurrent live runs queue up instead of rebuilding the
    same blocks under each other. `ARENA_LOCK` is read at the call, so a test that patches it never takes the real lock.

    The kernel drops the lock when the process dies, so a crashed run never leaves a stale lock. The notice goes to stderr
    because stdout carries the result line.
    """
    path = path or ARENA_LOCK
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("waiting for arena", file=sys.stderr, flush=True)
            fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def burning(rcon: Rcon, player: str = PLAYER) -> bool:
    reply = rcon.command(f"data get entity {player} Fire")
    return bool((m := re.search(r"(-?\d+)s\b", reply)) and int(m.group(1)) > 0)


def heal(rcon: Rcon, player: str = PLAYER) -> None:
    """Full health and food, and no fire left from the last run's lava."""
    rcon.command(f"effect give {player} minecraft:instant_health 1 10 true")
    rcon.command(f"effect give {player} minecraft:saturation 1 10 true")
    deadline = time.monotonic() + MAX_BURN_WAIT_S
    while burning(rcon, player) and time.monotonic() < deadline:
        time.sleep(0.5)


def park_and_heal(rcon: Rcon, player: str = PLAYER) -> None:
    """Moves the player out of the way and gives every run the same start."""
    rcon.command(f"tp {player} {PARK_POSE}")
    heal(rcon, player)


def death_count(rcon: Rcon, player: str = PLAYER) -> int:
    reply = rcon.command(f"scoreboard players get {player} deaths")
    return int(m.group(1)) if (m := re.search(r"has (\d+)", reply)) else 0  # unset until the first death


def build_scene(rcon: Rcon, scene: Scene, player: str = PLAYER) -> None:
    for command in scene.commands():
        rcon.command(command)
    pose = scene.start
    rcon.command(f"tp {player} {pose.x:g} {pose.y} {pose.z:g} {pose.yaw} {pose.pitch}")


def scene_id(scene: Scene) -> str:
    return f"{scene.family}-{scene.seed}"


def run_stamp() -> str:
    """How every run id starts: the time, then a named set's name, so runs on two sets that start in the same second get two directories."""
    stamp = time.strftime("%Y%m%d-%H%M%S")
    return stamp if SET.is_default else f"{stamp}-{SET.name}"


def make_run_id(scene: Scene, label: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]", "-", f"{run_stamp()}-{scene_id(scene)}-{label}")


def parse_scene(text: str) -> Scene:
    """`early_game:12` is seed 12 of the early-game family. Only the `PLAYED` families are played live; the other families of `scene.py` label
    saved frames (`spatial.py`)."""
    family, _, seed = text.partition(":")
    if family not in PLAYED:
        raise SystemExit(f"{text}: only {' and '.join(f'{name}:<seed>' for name in PLAYED)} scenes are played")
    return Scene.from_seed(family, int(seed or 0))


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] == "spatial":
        from liveeval import spatial

        spatial.main(sys.argv[2:])
        return
    if len(sys.argv) > 1 and sys.argv[1] == "history":
        from liveeval import run_record

        run_record.main(sys.argv[2:])
        return
    if len(sys.argv) > 1 and sys.argv[1] == "export-harbor":
        from liveeval import harbor_export

        harbor_export.main(sys.argv[2:])
        return
    if len(sys.argv) > 1 and sys.argv[1] == "bench":
        from liveeval import bench

        bench.main(sys.argv[2:])
        return
    if len(sys.argv) > 1 and sys.argv[1] == "backfill-run-records":
        from liveeval import backfill

        backfill.main(sys.argv[2:])
        return
    parser = argparse.ArgumentParser()
    parser.add_argument("scene", help="early_game:<seed>, cliff_ledge:<seed>, or restore")
    parser.add_argument("--task", help="table or pickaxe for early_game (liveeval/early_game.py), reach for cliff_ledge (liveeval/reach.py)")
    parser.add_argument("--stall-seconds", type=float, help="end a reach run as stalled after this many seconds of play without getting nearer the gold (default 60)")
    parser.add_argument("--label", help="names the agent in the run id and the result (default programming)")
    parser.add_argument("--seconds", type=float, help="the run's time limit (default the task's: 600 for table, 1800 for pickaxe, 180 for reach)")
    parser.add_argument("--human", metavar="PLAYER", help="a person plays the task as this test name (human_ and up to 10 lowercase letters or digits), and no agent runs")
    parser.add_argument("--message-at", action="append", default=[], metavar="SECONDS:TEXT", help="send the agent TEXT as a user message after SECONDS of play (repeatable; see liveeval/interventions.py)")
    parser.add_argument("--kill-at", type=float, metavar="SECONDS", help="SIGKILL the agent after SECONDS of play, then reconcile its run: the run ends as killed")
    parser.add_argument("--agent-args", default="", help='extra agent flags, e.g. "--disable-tool parallel"')
    parser.add_argument("--retry-rate-limited", type=int, default=0, metavar="N", help="run a rate-limited run again up to N times, after a wait of 2 minutes that doubles up to 15 (default 0)")
    args = parser.parse_args()
    if args.scene == "restore":
        with arena_lock(), Rcon() as rcon:
            restore_world(rcon)
        return
    scene = parse_scene(args.scene)
    from liveeval import early_game  # imports this module

    print(json.dumps(retry_rate_limited(lambda: early_game.run_cli(scene, args), args.retry_rate_limited)))


if __name__ == "__main__":
    main()
