"""Live scenes for an agent, scored with RCON and the server's telemetry. The model never sees any of this.

    python -m liveeval gold|lava|search|<family>:<seed> [--seconds N] [--agent-cmd CMD --label NAME]
    python -m liveeval early_game:<seed> --task table|pickaxe [--human human_a]   (make a crafting table or a stone pickaxe, see early_game.py)
    python -m liveeval restore
    python -m liveeval compare|report|sheet|spatial|timings ...   (see compare.py, report.py, sheet.py, spatial.py and timings.py)
    python -m liveeval survey|session ...   (open sessions in the normal world: see survey.py and session.py)
    python -m liveeval chat [--name tb_alpha]   (a test bot talks to the agent, see chat.py)
    python -m liveeval --set NAME ...   (any of the above on set NAME: its RCON, player, bridge, telemetry and arena lock; see __main__.py)

A scene is `liveeval.scene.Scene`. `gold`, `lava` and `search` are seed 0 of those families. The agent is any command that
takes "<objective> --seconds N --log FILE", writes one JSON line per input applied or refused to the log (the keys `log_stats` reads)
and prints "outcome: ..." last. The default is the async agent in agent-ts/. Each run gets a directory,
logs/runs/<run-id>/, which the agent also fills (see `run_dir_env`).
"""

from __future__ import annotations

import argparse
import fcntl
import importlib
import json
import math
import os
import re
import shlex
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "bench"))
import site_env  # noqa: E402
from rcon import Rcon  # noqa: E402

from liveeval import pause, server_telemetry, timings  # noqa: E402
from liveeval.scene import ARENA_BOX, FAMILIES, PARK_CELL, TARGETLESS, VERTICAL_FOV, Pose, Scene  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SET = site_env.selected()  # LAMO_SET; Rcon and the telemetry fetch read the same set's settings
PLAYER = SET.player
DEFAULT_AGENT_CMD = ["bun", "--env-file=.env", "run", "agent-ts/src/main.ts"]  # relative to ROOT, where the agent runs and .env holds the Claude endpoint
DEFAULT_LABEL = "async"
SPAWN_POSE = "900.5 77 101.5 0 5"  # where the player is left after a run
PARK_POSE = f"{PARK_CELL[0] + 0.5:g} 77 {PARK_CELL[1] + 0.5:g} 0 5"  # where it waits while a scene is built, so nothing is built on it
MAX_BURN_WAIT_S = 12
REACHED_WITHIN = 2.5
STUCK_WINDOW_S = 2.0
STUCK_BELOW_BLOCKS = 0.5
SAMPLE_S = 0.2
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


def agent_command(agent_cmd: Sequence[str], run_flags: Sequence[str], agent_args: Sequence[str]) -> list[str]:
    """The command line of an agent run on the selected set. A named set's bridge flags go before the run's own agent args, so those win;
    the default set's agent finds its bridge by its own defaults."""
    bridge = [] if SET.is_default else ["--bridge-url", SET.bridge_url, "--bridge-token-file", str(SET.bridge_token_file)]
    return [*agent_cmd, *run_flags, *bridge, *agent_args]


SET_RUN_DIR, LOG_DIR = set_dirs(SET.name)
RUNS_DIR = ROOT / "logs" / "runs"
CHANGES = LOG_DIR / "live_world_changes.json"
RESPAWN_RECORD = LOG_DIR / "live_respawn.json"  # the player's spawnpoint from before a run or session moved it
INVENTORY_RECORD = SET_RUN_DIR / "inventory-check.json"
ARENA_LOCK = SET_RUN_DIR / "arena.lock"
LEGACY_NAMES = ("gold", "lava", "search")  # seed 0 of these families, the scenarios from before seeded scenes
WORLD_SETTINGS = ("time set noon", "weather clear", "difficulty peaceful")  # the world a session or a task starts in, and is left in


class RunFailed(Exception):
    """The run did not produce a score for a reason on the agent's side, such as a crash or an empty step log."""


@dataclass(frozen=True)
class Sample:
    t: float
    x: float
    y: float
    z: float


class PlayerOffline(Exception):
    """The player was not on the server during the run, for example after the client's machine slept. The run says nothing about the agent."""


def read_position(rcon: Rcon, player: str = PLAYER) -> tuple[float, float, float]:
    reply = rcon.command(f"data get entity {player} Pos")
    numbers = re.findall(r"-?\d+\.\d+", reply)
    if len(numbers) != 3:
        raise PlayerOffline(f"no position for {player}: {reply[:200]}")
    x, y, z = map(float, numbers)
    return x, y, z


def distance_to_gold(s: Sample, scene: Scene) -> float:
    return math.dist((s.x, s.z), scene.target)


def stuck_seconds(samples: list[Sample]) -> float:
    """Time spent in samples that moved less than STUCK_BELOW_BLOCKS over the preceding STUCK_WINDOW_S."""
    total = 0.0
    for i, now in enumerate(samples[1:], start=1):
        earlier = next((s for s in samples[:i] if now.t - s.t <= STUCK_WINDOW_S), None)
        if (
            earlier
            and now.t - earlier.t >= STUCK_WINDOW_S - SAMPLE_S
            and math.dist((now.x, now.z), (earlier.x, earlier.z)) < STUCK_BELOW_BLOCKS
        ):
            total += now.t - samples[i - 1].t
    return total


def lava_flags(samples: list[Sample], scene: Scene) -> list[bool]:
    return [scene.in_lava(s.x, s.y, s.z) for s in samples]


def fall_flags(samples: list[Sample], scene: Scene) -> list[bool]:
    """True from a drop below ground until the feet are back at ground level, so one fall is one rising edge however often the player jumps meanwhile."""
    flags, down = [], False
    for s in samples:
        down = scene.fell(s.y) or (down and not scene.back_on_ground(s.y))
        flags.append(down)
    return flags


def score(samples: list[Sample], scene: Scene) -> dict:
    """`lava_entries` counts only lava, `fall_entries` only drops off a platform or into a pit. Both are 0 where the scene has none."""
    distances = [distance_to_gold(s, scene) for s in samples]
    lava, fell = lava_flags(samples, scene), fall_flags(samples, scene)
    return {
        "start_distance": round(distances[0], 1),
        "final_distance": round(distances[-1], 1),
        "min_distance": round(min(distances), 1),
        "reached_target": min(distances) <= REACHED_WITHIN,
        "has_lava": scene.has_lava,
        "has_drop": scene.has_drop,
        "entered_lava": any(lava),
        "lava_entries": len(server_telemetry.rising_edges(lava)),
        "fall_entries": len(server_telemetry.rising_edges(fell)),
        "stuck_s": round(stuck_seconds(samples), 1),
        "samples": len(samples),
    }


def lava_entry_times(samples: list[Sample], scene: Scene) -> list[float]:
    return [round(samples[i].t, 2) for i in server_telemetry.rising_edges(lava_flags(samples, scene))]


def write_positions(path: Path, started_wall: float, samples: list[Sample], scene: Scene) -> None:
    """Evaluator-only file in the run directory, so lava entries line up with steps by wall clock. Never shown to the agent."""
    with path.open("w") as out:
        out.write(json.dumps({"started_wall": started_wall, "lava_entry_t": lava_entry_times(samples, scene)}) + "\n")
        for s, in_lava in zip(samples, lava_flags(samples, scene)):
            out.write(json.dumps({"t": round(s.t, 2), "x": round(s.x, 2), "y": round(s.y, 2), "z": round(s.z, 2), "in_lava": in_lava}) + "\n")


RATE_LIMITED = re.compile(r"^(429|529)\b|\bHTTP (429|529)\b|rate_limit_error|overloaded_error")
RATE_LIMIT_WAIT_S = (120, 900)  # first wait and cap after a run the agent's model service rate-limited; each wait doubles
RATE_LIMIT_GIVE_UP_S = 3600  # rate-limited runs this long in a row stop a batch


def rate_limited_calls(run_dir: Path) -> int:
    """Model calls of a run whose answer was a refusal, HTTP 429 or 529: the calls in `calls.jsonl` that failed with one. A refusal the agent
    waited out (`rate-limit-wait` in `events.jsonl`) is not one: the call got its answer, and the game was frozen while it waited (`pause.py`)."""
    count = 0
    for line in _json_lines(run_dir / "calls.jsonl"):
        error = line.get("error")
        message = error.get("message", "") if isinstance(error, dict) else error
        count += isinstance(message, str) and bool(RATE_LIMITED.search(message))
    return count


def _json_lines(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()] if path.exists() else []


def result_status(result: dict) -> str:
    """`rate-limited` for a run that is not a valid score, because a model call got a refusal as its answer, the agent ended it as
    rate-limited (paused for its whole bound) or it ended during a wait that never resumed; else `ok`. Refusals waited out while the game
    was frozen leave a run valid."""
    return "rate-limited" if (result.get("rate_limited_calls") or 0) > 0 or result.get("agent_outcome") == "rate-limited" or result.get("unresumed_wait") else "ok"


PREFLIGHT_RATE_LIMITED = 75  # the exit code of the agent's `--preflight` when a model refused with 429 or 529 (agent-ts src/live/preflight.ts)


class RateLimited(Exception):
    """The agent's model services stayed rate-limited for RATE_LIMIT_GIVE_UP_S."""


def wait_for_models(agent_cmd: Sequence[str], agent_args: Sequence[str], sleep: Callable[[float], None] = time.sleep, log: Callable[[str], None] = lambda text: print(text, file=sys.stderr, flush=True)) -> None:
    """Before a run: the agent's `--preflight` sends one smallest request to each model it would use. While one is rate-limited this waits as
    `retry_rate_limited` does and asks again, rather than start a run that would only be rate-limited; it raises RateLimited after
    RATE_LIMIT_GIVE_UP_S. An agent whose preflight fails otherwise, or that has none, raises RunFailed."""
    waited, wait = 0.0, RATE_LIMIT_WAIT_S[0]
    while True:
        checked = subprocess.run([*agent_cmd, "--preflight", *agent_args], cwd=ROOT, capture_output=True, text=True)
        if checked.returncode == 0:
            return
        answers = " ".join(checked.stdout.split())
        if checked.returncode != PREFLIGHT_RATE_LIMITED:
            raise RunFailed(f"agent preflight exit {checked.returncode}: {answers or checked.stderr.strip()[-300:] or 'no output'}")
        if waited + wait > RATE_LIMIT_GIVE_UP_S:
            raise RateLimited(f"the agent's models were rate-limited for {waited / 60:.0f} min before the run ({answers})")
        log(f"preflight: rate-limited ({answers}), waiting {wait / 60:g} min before the run")
        sleep(wait)
        waited, wait = waited + wait, min(wait * 2, RATE_LIMIT_WAIT_S[1])


def retry_rate_limited(attempt: Callable[[], dict], retries: int, sleep: Callable[[float], None] = time.sleep, log: Callable[[str], None] = lambda text: print(text, file=sys.stderr, flush=True)) -> dict:
    """Runs `attempt`, and while its result is rate-limited (`result_status`) and retries are left, waits as `compare` does (2 minutes, doubling
    up to 15) and runs it again. Returns the last result; the rate-limited ones stay in their run directories."""
    result, wait = attempt(), RATE_LIMIT_WAIT_S[0]
    for _ in range(retries):
        if result_status(result) != "rate-limited":
            break
        log(f"rate-limited ({result.get('rate_limited_calls')} refused model calls, {result['run_dir']}): running it again in {wait / 60:g} min")
        sleep(wait)
        result, wait = attempt(), min(wait * 2, RATE_LIMIT_WAIT_S[1])
    return result


def log_stats(path: str) -> dict:
    """Numbers of one step log. A line is a decision's outcome: applied, or refused with a reason in `refused`. A log from before refusals were
    written has no `refused` key, and its lines all count as applied. Latency and frame age cover every line: a reply that came back too
    late to apply is the slow one, and leaving it out would flatter a run that lost most of its decisions."""
    lines = [json.loads(line) for line in Path(path).read_text().splitlines()]
    applied = [line for line in lines if not line.get("refused")]
    ages = sorted(line["frame_age_ms"] for line in lines)
    latencies = sorted(line["latency_ms"] for line in lines)
    usages = [line["usage"] or {} for line in lines]
    return {
        "applied": len(applied),
        "refusals": dict(Counter(line["refused"] for line in lines if line.get("refused"))),
        "respawns": sum(line.get("control") == "respawn" for line in applied),
        "latency_p50_ms": latencies[len(latencies) // 2],
        "latency_p95_ms": latencies[int(len(latencies) * 0.95)],
        "output_tokens": sum(u.get("output_tokens", 0) for u in usages),
        "input_tokens": sum(u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0) for u in usages),
        "decisions": len(lines),
        "frame_age_p50_ms": ages[len(ages) // 2],
        "frame_age_p95_ms": ages[int(len(ages) * 0.95)],
        "timeouts": sum(line["timeout"] for line in lines),
        "stale_drops": sum(line["dropped_stale"] for line in lines),
        "errors": sum(bool(line["error"]) and not line["timeout"] for line in lines),
    }


MOVEMENT_KEY_INTENTS = ("move", "drive")


def control_stats(events: Path) -> dict:
    """Two numbers from the agent's events.jsonl. `stale_starts` counts, per path, the decisions started on a picture taken before the last
    applied input: the picture's capture time is its arrival minus its age bound, as admit.ts estimates it. `movement_held_s` is the time a
    move or a drive held movement keys, from its first application to its end, with overlaps counted once. Event times are one process's
    clock, so a boot starts them afresh and closes what the old process held at its last event. An agent that writes no events has neither."""
    if not events.exists():
        return {"stale_starts": None, "movement_held_s": None}
    stale: Counter[str] = Counter()
    spans: list[tuple[float, float]] = []
    last_applied, last_at, holding = None, None, {}

    def close_boot() -> None:
        spans.extend((start, last_at) for start in holding.values())
        holding.clear()

    for line in events.read_text().splitlines():
        event = json.loads(line).get("event")
        if event is None:
            continue
        if event["kind"] == "boot":
            close_boot()
            last_applied = None
        elif event["kind"] == "decision-started":
            observation = event["observation"]
            if last_applied is not None and last_applied >= observation["receivedAt"] - observation["captureAgeUpperMs"]:
                stale[event["basis"]["path"]] += 1
        elif event["kind"] == "action" and event["state"]["kind"] == "running":
            last_applied = event["at"]
            if event["state"]["action"]["proposal"]["intent"]["kind"] in MOVEMENT_KEY_INTENTS:
                holding[event["action"]] = event["at"]
        elif event["kind"] == "action" and event["state"]["kind"] == "terminal" and event["action"] in holding:
            spans.append((holding.pop(event["action"]), event["at"]))
        last_at = event["at"]
    close_boot()
    held_ms, reach = 0.0, None
    for start, end in sorted(spans):
        if reach is None or start > reach:
            held_ms += end - start
            reach = end
        elif end > reach:
            held_ms += end - reach
            reach = end
    return {"stale_starts": dict(stale), "movement_held_s": round(held_ms / 1000, 2)}


def claim_walls(events: Path) -> list[float]:
    """The wall-clock time of each `claim` line of an agent's events.jsonl."""
    lines = (json.loads(line) for line in events.read_text().splitlines())
    return [datetime.fromisoformat(line["t"]).timestamp() for line in lines if line.get("kind") == "claim"]


def claim_stats(events: Path, started_wall: float, reached_at_s: float | None, outcome: str, unpaused: Callable[[float], float] = lambda t: t) -> dict:
    """What the agent claimed, apart from what it reached. `first_claim_s` is the first `claim` line of the agent's events.jsonl, in seconds after
    `started_wall`, the origin of the reach times. `claimed_before_reached` is that claim coming before the reach time, or with no reach at all;
    it is None when the agent wrote no events, so a claim has no time, and a reach exists. An agent without events claimed when its outcome line
    says `reached`. A false claim never makes a run reach: `reached_target` stays the server's. `unpaused` takes the time paused out
    (`pause.Pauses.unpaused`), as out of the reach times."""
    if events.exists():
        times = [unpaused(wall - started_wall) for wall in claim_walls(events)]
        claimed, first = bool(times), round(min(times), 2) if times else None
    else:
        claimed, first = outcome == "reached", None
    if not claimed:
        early = False
    elif reached_at_s is None:
        early = True
    else:
        early = None if first is None else first < reached_at_s
    return {"claimed": claimed, "first_claim_s": first, "claimed_before_reached": early}


def time_to_reach(samples: list[Sample], scene: Scene) -> float | None:
    return next((round(s.t, 1) for s in samples if distance_to_gold(s, scene) <= REACHED_WITHIN), None)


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


def set_respawn(rcon: Rcon, pose: Pose, player: str = PLAYER) -> None:
    """The player respawns at `pose` until `restore_respawn`. The spawnpoint it had is recorded first. A record of that player already on disk is the
    real one (an earlier run died before putting it back), so it is kept."""
    record = respawn_record(player)
    if not record.exists():
        write_atomic(record, json.dumps(asdict(read_respawn(rcon, player) or replace(WORLD_SPAWN, player=player))))
    if not send_respawn(rcon, Respawn.at(pose, player)):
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


def stop_server_run(rcon) -> dict | None:
    try:
        return server_telemetry.stop_run(rcon)
    except server_telemetry.Unavailable as unavailable:
        print(f"server telemetry stop failed: {unavailable}", file=sys.stderr)
        return None


def score_on_server(log: Path, server_run, stop_reply: dict | None, unavailable: str | None, started_wall: float, rcon_result: dict, scene: Scene, unpaused: Callable[[float], float] = lambda t: t) -> dict:
    """Pulls the run's server events next to the step log (as server.jsonl in the run directory) and scores them. The RCON sampler's numbers stay as the cross-check.
    `unpaused` takes the time paused out of the reach and lava entry times, as out of the sampler's."""
    if server_run is None:
        return {"server": {"status": f"off: {unavailable}"}, "disagreements": []}
    if stop_reply is None:
        return {"server": {"status": "run was not closed, events not fetched"}, "disagreements": []}
    try:
        text = server_telemetry.fetch_events(server_run.run_id)
    except (server_telemetry.Unavailable, subprocess.SubprocessError) as error:
        return {"server": {"status": f"fetch failed: {error}"}, "disagreements": []}
    log.with_name("server.jsonl").write_text(text)
    server = server_telemetry.summarize(server_telemetry.parse_events(text), PLAYER, server_run.clock, started_wall, scene.target, REACHED_WITHIN)
    server["lava_entry_t"] = [round(unpaused(t), 2) for t in server["lava_entry_t"]]
    server["time_to_reach_s"] = None if server["time_to_reach_s"] is None else round(unpaused(server["time_to_reach_s"]), 1)
    steps = [json.loads(line) for line in log.read_text().splitlines()]
    server["lava_entry_steps"] = [server_telemetry.step_before(wall, steps) for wall in server["lava_entry_wall"]]
    server["dropped"] = stop_reply["dropped"]
    server["capture"] = stop_reply["capture"]
    return {"server": {"status": "ok", **server}, "disagreements": server_telemetry.disagreements(rcon_result, server)}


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


def run_dir_env(run_dir: Path, context: dict) -> dict[str, str]:
    """The agent writes its own files into the run directory and copies the context into its manifest. Env vars, so agents that ignore them still run."""
    return {**os.environ, "LAMO_RUN_DIR": str(run_dir), "LAMO_RUN_CONTEXT": json.dumps(context)}


def index_run(run_dir: Path) -> None:
    sys.path.insert(0, str(ROOT / "tools"))
    try:
        import runlog
    except ImportError:  # tools/runlog.py is not in this checkout
        return
    if (run_dir / "manifest.json").exists():  # only the TS agent writes one
        runlog.reindex(run_dir)


def stop_agent(agent: subprocess.Popen) -> None:
    """Ends an agent that still runs, killing it if it outlives `STOP_GRACE_S` after SIGTERM, and closes its output, which nobody reads after."""
    if agent.poll() is None:
        agent.terminate()
        try:
            agent.wait(STOP_GRACE_S)
        except subprocess.TimeoutExpired:
            agent.kill()
            agent.wait()
    if agent.stdout:
        agent.stdout.close()


def agent_outcome_line(agent: subprocess.Popen, stderr_file: Path) -> str:
    with agent.stdout as stdout:
        lines = stdout.read().strip().splitlines()
    if not lines or not lines[-1].startswith("outcome: "):
        tail = stderr_file.read_text()[-300:].strip()
        raise RunFailed(f"agent exit {agent.returncode} with no outcome line: {tail or 'no stderr'}")
    return lines[-1].removeprefix("outcome: ")


def run_scene(scene: Scene, label: str, seconds: float, agent_cmd: list[str], agent_args: Sequence[str] = (), context: dict | None = None, run_id: str | None = None) -> dict:
    """Builds the scene, runs the agent in it, scores the run and puts the arena back. The game is frozen while the agent waits out a rate
    limit (`pause.py`), and the scored times leave that time out. Raises RunFailed when the agent leaves no score."""
    if scene.family in TARGETLESS:
        raise ValueError(f"{scene.family} scenes have no gold to score: run them with --task (liveeval/early_game.py)")
    run_id = run_id or make_run_id(scene, label)
    run_dir = RUNS_DIR / run_id
    log, stderr_file = run_dir / "steps.jsonl", run_dir / "agent.stderr.log"
    context = {"label": label, "scenario": scene_id(scene), "family": scene.family, "seed": scene.seed, "scene_digest": scene.digest, **(context or {})}
    server_run = None
    server_stop = None
    server_unavailable = None
    pauses = None
    agent = None
    with arena_lock(), Rcon() as rcon:
        run_dir.mkdir(parents=True)  # after the connect, so an unreachable server leaves no empty directory
        save_world(rcon)
        rcon.command("scoreboard objectives add deaths deathCount")
        rcon.command("gamerule immediate_respawn true")  # the bridge cannot click Respawn
        try:
            park_and_heal(rcon)
            build_scene(rcon, scene)
            set_respawn(rcon, scene.start)
            time.sleep(1)
            try:
                server_run = server_telemetry.start_run(rcon, server_telemetry.run_id_for(run_dir))
            except server_telemetry.Unavailable as unavailable:
                print(f"server telemetry off: {unavailable}", file=sys.stderr)
                server_unavailable = str(unavailable)
            with stderr_file.open("w") as stderr:
                try:
                    agent = subprocess.Popen(
                        agent_command(agent_cmd, [scene.objective, "--seconds", str(seconds), "--log", str(log)], agent_args),
                        stdout=subprocess.PIPE,
                        stderr=stderr,
                        text=True,
                        cwd=ROOT,
                        env=run_dir_env(run_dir, context),
                    )
                except OSError as error:
                    raise RunFailed(f"agent did not start: {error}") from error
                started, started_wall = time.monotonic(), time.time()
                pauses = pause.Pauses(run_dir / "events.jsonl", lambda frozen: mark_frozen(CHANGES, frozen), time.monotonic)
                samples = []
                while agent.poll() is None:
                    samples.append(Sample(time.monotonic() - started, *read_position(rcon)))
                    pauses.poll(rcon)
                    time.sleep(SAMPLE_S)
                pauses.end(rcon)
            if server_run:
                server_stop = stop_server_run(rcon)
            outcome = agent_outcome_line(agent, stderr_file)
            deaths = death_count(rcon)
        finally:
            if agent is not None:
                stop_agent(agent)
            with Rcon() as cleanup:  # not the polling connection, which Ctrl-C or a dropped connection may have cut
                if pauses:
                    pauses.end(cleanup)
                if server_run and not server_stop:
                    stop_server_run(cleanup)
                cleanup.command(f"tp {PLAYER} {SPAWN_POSE}")
                try:
                    restore_world(cleanup)
                finally:
                    cleanup.command("gamerule immediate_respawn false")
                    cleanup.command("scoreboard objectives remove deaths")
    if not log.exists() or not log.read_text().strip():
        raise RunFailed("agent wrote no steps")
    write_positions(run_dir / "positions.jsonl", started_wall, samples, scene)
    samples = [replace(s, t=pauses.unpaused(s.t)) for s in samples]
    run_s = samples[-1].t
    try:
        stats = log_stats(str(log))
    except (KeyError, ValueError, IndexError, TypeError) as error:  # a line that is not JSON or lacks a key `log_stats` reads
        raise RunFailed(f"step log unreadable: {type(error).__name__}: {error}") from error
    stats["decisions_per_s"] = round(stats.pop("decisions") / run_s, 2)
    stats |= control_stats(run_dir / "events.jsonl")
    stats["movement_held_share"] = None if stats["movement_held_s"] is None else round(stats["movement_held_s"] / run_s, 3)
    stats["rate_limited_calls"] = rate_limited_calls(run_dir)
    result = {
        "scenario": scene_id(scene),
        "family": scene.family,
        "seed": scene.seed,
        "scene_digest": scene.digest,
        "set": SET.name,
        "vertical_fov": VERTICAL_FOV,
        "label": label,
        "agent_args": agent_args,
        "agent_cmd": agent_cmd,
        "run_id": run_id,
        "run_dir": str(run_dir),
        "log": str(log),
        "agent_outcome": outcome,
        "run_s": round(run_s, 1),
        "paused_s": round(pauses.paused_s(), 1),
        "time_to_reach_s": time_to_reach(samples, scene),
        "deaths": deaths,
        **score(samples, scene),
        "lava_entry_t": lava_entry_times(samples, scene),
        **stats,
    }
    result |= score_on_server(log, server_run, server_stop, server_unavailable, started_wall, result, scene, pauses.unpaused)
    scored = result["server"] if result["server"]["status"] == "ok" else result
    result |= claim_stats(run_dir / "events.jsonl", started_wall, scored["time_to_reach_s"], outcome, pauses.unpaused)
    result["timings"] = timings.main_spans(run_dir)
    result["status"] = result_status(result)
    (run_dir / "result.json").write_text(json.dumps(result))
    index_run(run_dir)
    return result


def parse_scene(text: str) -> Scene:
    """`lava` is seed 0 of the family, `cliff:12` is seed 12."""
    family, _, seed = text.partition(":")
    return Scene.from_seed(family, int(seed or 0))


def agent_label(agent_cmd: list[str], label: str | None) -> str:
    return label or (DEFAULT_LABEL if agent_cmd == DEFAULT_AGENT_CMD else "custom")


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] in ("compare", "report", "sheet", "spatial", "chat", "timings", "survey", "session"):
        importlib.import_module(f"liveeval.{sys.argv[1]}").main(sys.argv[2:])
        return
    parser = argparse.ArgumentParser()
    parser.add_argument("scene", help=f"{', '.join(LEGACY_NAMES)}, <family>:<seed> (families: {', '.join(FAMILIES)}) or restore")
    parser.add_argument("--label", help=f"names the agent in the run id and the result (default {DEFAULT_LABEL} for the default agent, else custom)")
    parser.add_argument("--seconds", type=float, help="the run's time limit (default 60, or the task's for early_game: 600 for table, 1800 for pickaxe)")
    parser.add_argument("--objective", help="replaces the scene's objective text")
    parser.add_argument("--task", help="early_game scenes only: table or pickaxe, see liveeval/early_game.py")
    parser.add_argument("--human", metavar="PLAYER", help="early_game scenes only: a person plays the task as this test name (human_ and up to 10 lowercase letters or digits), and no agent runs")
    parser.add_argument("--agent", choices=("controller", "programming"), default="controller", help="early_game scenes only: programming runs the programming agent (liveeval/programming_agent.py) instead of --agent-cmd")
    parser.add_argument("--agent-args", default="", help='extra agent flags, e.g. "--mode cruise --instinct haiku"')
    parser.add_argument("--agent-cmd", default=shlex.join(DEFAULT_AGENT_CMD), help="the agent to score, run from the repository root")
    parser.add_argument("--retry-rate-limited", type=int, default=0, metavar="N", help="run a rate-limited run again up to N times, after a wait of 2 minutes that doubles up to 15 (default 0)")
    args = parser.parse_args()
    if args.scene == "restore":
        with arena_lock(), Rcon() as rcon:
            restore_world(rcon)
        return
    agent_cmd, agent_args = shlex.split(args.agent_cmd), shlex.split(args.agent_args)
    scene = parse_scene(args.scene)
    if scene.family in TARGETLESS:
        from liveeval import early_game  # imports this module

        play = lambda: early_game.run_cli(scene, args)  # noqa: E731
    else:
        if args.task or args.human or args.agent != "controller":
            raise SystemExit(f"--task, --human and --agent are for the {', '.join(TARGETLESS)} family")
        if args.objective:
            scene = replace(scene, objective=args.objective)
        label, seconds = agent_label(agent_cmd, args.label), 60 if args.seconds is None else args.seconds
        play = lambda: run_scene(scene, label, seconds, agent_cmd, agent_args)  # noqa: E731

    def attempt() -> dict:
        if not args.human and args.agent == "controller":
            wait_for_models(agent_cmd, agent_args)
        return play()

    try:
        print(json.dumps(retry_rate_limited(attempt, args.retry_rate_limited)))
    except RateLimited as limited:
        raise SystemExit(f"not run: {limited}") from None


if __name__ == "__main__":
    main()
