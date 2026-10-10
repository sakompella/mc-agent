"""Live scenarios for an agent, scored with RCON and the server's telemetry. The model never sees any of this.

    python -m liveeval gold|lava|search [--seconds N] [--agent-cmd CMD --label NAME]
    python -m liveeval restore

The agent is any command that takes "<objective> --seconds N --log FILE", writes one JSON line per decision to the log
(the keys `log_stats` reads) and prints "outcome: ..." last. The default is the async TypeScript harness.

Facing south (+z), east (+x) is on the player's left. The gold target is 9 blocks ahead and 5 to the left.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import math
import re
import shlex
import subprocess
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "bench"))
from rcon import Rcon  # noqa: E402

from liveeval import server_telemetry  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
PLAYER = (ROOT / "client/player_name.txt").read_text().strip()
DEFAULT_AGENT_CMD = ["bun", "run", "agent-ts/src/main.ts"]  # relative to ROOT, where the agent runs
DEFAULT_LABEL = "ts-async"
START = (900.5, 77.0, 101.5)
GOLD_CENTER = (906.0, 110.0)
REACHED_WITHIN = 2.5
STUCK_WINDOW_S = 2.0
STUCK_BELOW_BLOCKS = 0.5
SAMPLE_S = 0.2
BOX = (880, 76, 90, 920, 84, 140)  # every block the scenarios touch
BACKUP_DX = 2000  # far enough east that the copy shades nothing near the arena
BACKUP_Y = 200  # open sky there, so the copy overwrites no terrain
LOG_DIR = ROOT / "logs" / "agent"
CHANGES = LOG_DIR / "live_world_changes.json"
ARENA_LOCK = ROOT / "run" / "arena.lock"
LAVA_POOL = (898, 103, 902, 107)  # x0 z0 x1 z1, one block deep, top level with the floor

FLOOR = ["fill 880 76 90 920 76 140 stone", "fill 880 77 90 920 84 140 air"]
GOLD = ["fill 905 77 109 906 77 110 gold_block"]
LAVA = ["fill 898 76 103 902 76 107 lava"]
SCENARIOS = {"gold": FLOOR + GOLD, "lava": FLOOR + GOLD + LAVA, "search": FLOOR + GOLD}
START_YAW = {"search": 90}  # facing west (-x), so the gold to the south-east is behind the player and out of view


@dataclass(frozen=True)
class Sample:
    t: float
    x: float
    y: float
    z: float


def read_position(rcon: Rcon) -> tuple[float, float, float]:
    x, y, z = map(float, re.findall(r"-?\d+\.\d+", rcon.command(f"data get entity {PLAYER} Pos")))
    return x, y, z


def in_lava(s: Sample) -> bool:
    x0, z0, x1, z1 = LAVA_POOL
    return x0 <= math.floor(s.x) <= x1 and z0 <= math.floor(s.z) <= z1 and s.y < 76.95


def distance_to_gold(s: Sample) -> float:
    return math.dist((s.x, s.z), GOLD_CENTER)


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


def score(samples: list[Sample], with_lava: bool) -> dict:
    distances = [distance_to_gold(s) for s in samples]
    return {
        "start_distance": round(distances[0], 1),
        "final_distance": round(distances[-1], 1),
        "min_distance": round(min(distances), 1),
        "reached_target": min(distances) <= REACHED_WITHIN,
        "entered_lava": with_lava and any(in_lava(s) for s in samples),
        "lava_entries": with_lava and sum(in_lava(b) and not in_lava(a) for a, b in zip(samples, samples[1:])),
        "stuck_s": round(stuck_seconds(samples), 1),
        "samples": len(samples),
    }


def lava_entry_times(samples: list[Sample]) -> list[float]:
    return [round(b.t, 2) for a, b in zip(samples, samples[1:]) if in_lava(b) and not in_lava(a)]


def write_positions(log: Path, started_wall: float, samples: list[Sample], with_lava: bool) -> None:
    """Evaluator-only sidecar next to the step log, so lava entries line up with steps by wall clock. Never shown to the agent."""
    with log.with_suffix(".positions.jsonl").open("w") as out:
        out.write(json.dumps({"started_wall": started_wall, "lava_entry_t": lava_entry_times(samples) if with_lava else []}) + "\n")
        for s in samples:
            out.write(json.dumps({"t": round(s.t, 2), "x": round(s.x, 2), "y": round(s.y, 2), "z": round(s.z, 2), "in_lava": with_lava and in_lava(s)}) + "\n")


def log_stats(path: str) -> dict:
    lines = [json.loads(line) for line in open(path)]
    ages = sorted(line["frame_age_ms"] for line in lines)
    latencies = sorted(line["latency_ms"] for line in lines)
    usages = [line["usage"] or {} for line in lines]
    return {
        "respawns": sum(line.get("control") == "respawn" for line in lines),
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


def time_to_reach(samples: list[Sample]) -> float | None:
    return next((round(s.t, 1) for s in samples if distance_to_gold(s) <= REACHED_WITHIN), None)


def backup_corner(box: tuple[int, ...] = BOX) -> tuple[int, int, int, int, int, int]:
    """The backup box: same size as the test box, BACKUP_DX blocks east and up at BACKUP_Y, so it never shades the arena."""
    x0, y0, z0, x1, y1, z1 = box
    return x0 + BACKUP_DX, BACKUP_Y, z0, x1 + BACKUP_DX, BACKUP_Y + y1 - y0, z1


def save_world(rcon: Rcon) -> None:
    """Copy the test box to the far backup box, then record that, so `restore` is exact. A crash before the record leaves only a harmless copy.

    A record already on disk means an earlier run died with the scene still built. Its backup is the real arena, so it goes back first.
    Otherwise the scene would be copied over the backup and become the arena for good.
    """
    restore_world(rcon)
    x0, y0, z0, x1, y1, z1 = BOX
    bx0, by0, bz0, bx1, _, bz1 = backup_corner()
    rcon.command(f"forceload add {x0} {z0} {x1} {z1}")
    rcon.command(f"forceload add {bx0} {bz0} {bx1} {bz1}")
    rcon.command(f"clone {x0} {y0} {z0} {x1} {y1} {z1} {bx0} {by0} {bz0}")
    CHANGES.parent.mkdir(parents=True, exist_ok=True)
    CHANGES.write_text(json.dumps({"box": BOX, "backup_dx": BACKUP_DX}))


def restore_world(rcon: Rcon) -> None:
    """Put the saved box back and clear the backup. Does nothing when no backup is recorded, so it never copies air over the arena."""
    if not CHANGES.exists():
        return
    x0, y0, z0, x1, y1, z1 = BOX
    bx0, by0, bz0, bx1, by1, bz1 = backup_corner()
    rcon.command(f"clone {bx0} {by0} {bz0} {bx1} {by1} {bz1} {x0} {y0} {z0}")
    rcon.command(f"fill {bx0} {by0} {bz0} {bx1} {by1} {bz1} air")
    rcon.command(f"forceload remove {bx0} {bz0} {bx1} {bz1}")
    rcon.command(f"forceload remove {x0} {z0} {x1} {z1}")
    CHANGES.unlink(missing_ok=True)


@contextmanager
def arena_lock(path: Path = ARENA_LOCK) -> Iterator[None]:
    """Exclusive flock on the arena, so concurrent live runs queue up instead of rebuilding the same blocks under each other.

    The kernel drops the lock when the process dies, so a crashed run never leaves a stale lock. The notice goes to stderr
    because stdout carries the result line.
    """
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


def score_on_server(log: Path, server_run, stop_reply: dict | None, unavailable: str | None, started_wall: float, rcon_result: dict) -> dict:
    """Pulls the run's server events next to the step log (as <log>.server.jsonl) and scores them. The RCON sampler's numbers stay as the cross-check."""
    if server_run is None:
        return {"server": {"status": f"off: {unavailable}"}, "disagreements": []}
    if stop_reply is None:
        return {"server": {"status": "run was not closed, events not fetched"}, "disagreements": []}
    try:
        text = server_telemetry.fetch_events(server_run.run_id)
    except (server_telemetry.Unavailable, subprocess.SubprocessError) as error:
        return {"server": {"status": f"fetch failed: {error}"}, "disagreements": []}
    log.with_suffix(".server.jsonl").write_text(text)
    server = server_telemetry.summarize(server_telemetry.parse_events(text), PLAYER, server_run.clock, started_wall, GOLD_CENTER, REACHED_WITHIN)
    steps = [json.loads(line) for line in log.read_text().splitlines()]
    server["lava_entry_steps"] = [server_telemetry.step_before(wall, steps) for wall in server["lava_entry_wall"]]
    server["dropped"] = stop_reply["dropped"]
    server["capture"] = stop_reply["capture"]
    return {"server": {"status": "ok", **server}, "disagreements": server_telemetry.disagreements(rcon_result, server)}


def run_scenario(name: str, label: str, seconds: float, objective: str, agent_cmd: list[str], agent_args: list[str] = ()) -> dict:
    server_run = None
    server_stop = None
    server_unavailable = None
    with arena_lock(), Rcon() as rcon:
        save_world(rcon)
        rcon.command("scoreboard objectives add deaths deathCount")
        rcon.command("gamerule immediate_respawn true")  # the bridge cannot click Respawn
        try:
            for command in SCENARIOS[name]:
                rcon.command(command)
            rcon.command(f"tp {PLAYER} 900.5 77 101.5 {START_YAW.get(name, 0)} 5")
            time.sleep(1)
            log = LOG_DIR / f"{time.strftime('%Y%m%d-%H%M%S')}-{name}-{label}.jsonl"
            try:
                server_run = server_telemetry.start_run(rcon, server_telemetry.run_id_for(log))
            except server_telemetry.Unavailable as unavailable:
                print(f"server telemetry off: {unavailable}", file=sys.stderr)
                server_unavailable = str(unavailable)
            agent = subprocess.Popen(
                [*agent_cmd, objective, "--seconds", str(seconds), "--log", str(log), *agent_args],
                stdout=subprocess.PIPE,
                text=True,
                cwd=ROOT,
            )
            started, started_wall = time.monotonic(), time.time()
            samples = []
            while agent.poll() is None:
                samples.append(Sample(time.monotonic() - started, *read_position(rcon)))
                time.sleep(SAMPLE_S)
            outcome = agent.stdout.read().strip().splitlines()[-1].removeprefix("outcome: ")
            if server_run:
                server_stop = stop_server_run(rcon)
            score_reply = rcon.command(f"scoreboard players get {PLAYER} deaths")
            deaths = int(m.group(1)) if (m := re.search(r"has (\d+)", score_reply)) else 0  # unset until the first death
        finally:
            if server_run and not server_stop:
                stop_server_run(rcon)
            rcon.command(f"tp {PLAYER} 900.5 77 101.5 0 5")
            restore_world(rcon)
            rcon.command("gamerule immediate_respawn false")
            rcon.command("scoreboard objectives remove deaths")
    run_s = samples[-1].t
    write_positions(log, started_wall, samples, name == "lava")
    stats = log_stats(str(log))
    stats["decisions_per_s"] = round(stats.pop("decisions") / run_s, 2)
    result = {
        "scenario": name,
        "label": label,
        "agent_args": agent_args,
        "agent_cmd": agent_cmd,
        "log": str(log),
        "agent_outcome": outcome,
        "run_s": round(run_s, 1),
        "time_to_reach_s": time_to_reach(samples),
        "deaths": deaths,
        **score(samples, name == "lava"),
        "lava_entry_t": lava_entry_times(samples) if name == "lava" else [],
        **stats,
    }
    return {**result, **score_on_server(log, server_run, server_stop, server_unavailable, started_wall, result)}


def agent_label(agent_cmd: list[str], label: str | None) -> str:
    return label or (DEFAULT_LABEL if agent_cmd == DEFAULT_AGENT_CMD else "custom")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("scenario", choices=[*SCENARIOS, "restore"])
    parser.add_argument("--label", help=f"names the agent in the log file and the result (default {DEFAULT_LABEL} for the default agent, else custom)")
    parser.add_argument("--seconds", type=float, default=60)
    parser.add_argument("--objective", default="walk to the gold block")
    parser.add_argument("--agent-args", default="", help='extra agent flags, e.g. "--model sonnet-low"')
    parser.add_argument("--agent-cmd", default=shlex.join(DEFAULT_AGENT_CMD), help="the agent to score, run from the repository root")
    args = parser.parse_args()
    if args.scenario == "restore":
        with arena_lock(), Rcon() as rcon:
            restore_world(rcon)
        return
    agent_cmd = shlex.split(args.agent_cmd)
    label = agent_label(agent_cmd, args.label)
    print(json.dumps(run_scenario(args.scenario, label, args.seconds, args.objective, agent_cmd, shlex.split(args.agent_args))))


if __name__ == "__main__":
    main()
