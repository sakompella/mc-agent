"""Evaluator-side client for the lamo-telemetry server plugin (server-plugin/lamo-telemetry).

Marks runs over RCON, pulls the run file over ssh and scores it. The agent never sees any of this.
"""

from __future__ import annotations

import json
import math
import re
import shlex
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "bench"))
import site_env  # noqa: E402

CLOCK_PINGS = 5
TIME_TOLERANCE_S = 0.5
FETCH_TIMEOUT_S = 60


class Unavailable(Exception):
    """The plugin is not installed, not loaded, or refused the command."""


@dataclass(frozen=True)
class ClockOffset:
    """Server clock minus this machine's clock, from the ping with the shortest round trip."""

    seconds: float
    rtt_ms: float


@dataclass(frozen=True)
class ServerRun:
    run_id: str
    clock: ClockOffset


def run_id_for(run_dir: Path) -> str:
    """The server's run id is the run directory's name, cleaned and capped."""
    return re.sub(r"[^A-Za-z0-9._-]", "-", run_dir.name)[:80]


def command(rcon, args: str) -> dict:
    text = rcon.command(f"lamo {args}").strip()
    try:
        reply = json.loads(text)
    except json.JSONDecodeError:
        raise Unavailable(f"/lamo {args}: {text[:120] or 'empty reply'}") from None
    if not reply.get("ok"):
        raise Unavailable(f"/lamo {args}: {reply.get('error')}")
    return reply


def measure_clock(rcon, pings: int = CLOCK_PINGS) -> ClockOffset:
    best = None
    for _ in range(pings):
        before = time.time()
        reply = command(rcon, "run status")
        after = time.time()
        offset = ClockOffset(reply["server_ms"] / 1000 - (before + after) / 2, (after - before) * 1000)
        best = min(best, offset, key=lambda c: c.rtt_ms) if best else offset
    return best


def start_run(rcon, run_id: str) -> ServerRun:
    """Callers hold the arena lock, so a run still open here belongs to a process that died. Close it first."""
    left_open = command(rcon, "run status")
    if left_open["active"]:
        print(f"closing run {left_open['run']} left open by an earlier process", file=sys.stderr)
        stop_run(rcon)
    clock = measure_clock(rcon)
    command(rcon, f"run start {run_id}")
    return ServerRun(run_id, clock)


def stop_run(rcon) -> dict:
    return command(rcon, "run stop")


def fetch_events(run_id: str) -> str:
    """The run file's text, over the ssh target in run/site.env, or from this Mac's disk when the server runs here
    (no MC_SERVER_SSH; see tools/mc.sh). No network listener is involved."""
    env = site_env.load()
    run_file = f"server/plugins/LamoTelemetry/runs/{run_id}.jsonl"
    if "MC_SERVER_SSH" not in env:
        local = Path(env.get("MC_SERVER_DIR", REPO_ROOT)) / run_file
        try:
            return local.read_text()
        except OSError as error:
            raise Unavailable(f"reading {local}: {error}") from None
    path = f"{env.get('MC_SERVER_DIR', 'clef-server')}/{run_file}"
    done = subprocess.run([*shlex.split(env["MC_SERVER_SSH"]), f"cat {shlex.quote(path)}"], capture_output=True, text=True, timeout=FETCH_TIMEOUT_S)
    if done.returncode:
        raise Unavailable(f"fetching {path}: {done.stderr.strip()[:200]}")
    return done.stdout


def parse_events(text: str) -> list[dict]:
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def wall_time(event: dict, clock: ClockOffset) -> float:
    """The event's time on this machine's clock."""
    return event["ms"] / 1000 - clock.seconds


def rising_edges(flags: list[bool]) -> list[int]:
    return [i for i in range(1, len(flags)) if flags[i] and not flags[i - 1]]


def summarize_player(events: list[dict], player: str, clock: ClockOffset, started_wall: float) -> dict:
    """What happened to one player in a run, whatever the objective: lava, damage, deaths. Times are seconds after started_wall."""
    mine = [e for e in events if e.get("player") == player]
    ticks = [e for e in mine if e["type"] == "tick"]

    def since_start(event: dict) -> float:
        return round(wall_time(event, clock) - started_wall, 2)

    entries = [ticks[i] for i in rising_edges([bool(e["in_lava"]) for e in ticks])]
    damage = [e for e in mine if e["type"] == "damage" and not e["cancelled"]]
    by_cause: dict[str, float] = {}
    for e in damage:
        by_cause[e["cause"]] = round(by_cause.get(e["cause"], 0.0) + e["final_damage"], 2)
    deaths = [e for e in mine if e["type"] == "death"]
    return {
        "samples": len(ticks),
        "lava_entries": len(entries),
        "lava_entry_t": [since_start(e) for e in entries],
        "lava_entry_wall": [round(wall_time(e, clock), 3) for e in entries],
        "deaths": len(deaths),
        "death_causes": [e["cause"] for e in deaths],
        "damage_taken": round(sum(e["final_damage"] for e in damage), 2),
        "damage_by_cause": by_cause,
        "respawns": sum(e["type"] == "respawn" for e in mine),
        "events": len(events),
        "clock_offset_s": round(clock.seconds, 4),
        "clock_rtt_ms": round(clock.rtt_ms, 1),
    }


def summarize(events: list[dict], player: str, clock: ClockOffset, started_wall: float, goal_xz: tuple[float, float], reached_within: float) -> dict:
    """Scores one run from server events. Times are seconds after started_wall, the same origin as the RCON sampler."""
    ticks = [e for e in events if e.get("player") == player and e["type"] == "tick"]
    distances = [math.dist((e["x"], e["z"]), goal_xz) for e in ticks]
    reach = next((e for e, d in zip(ticks, distances) if d <= reached_within), None)
    return {
        **summarize_player(events, player, clock, started_wall),
        "min_distance": round(min(distances), 1) if distances else None,
        "reached_target": reach is not None,
        "time_to_reach_s": round(round(wall_time(reach, clock) - started_wall, 2), 1) if reach else None,
    }


def disagreements(rcon_side: dict, server_side: dict) -> list[str]:
    """Where the RCON sampler and the server events differ. The sampler reads every 0.2 s, so it can miss short events."""
    found = []
    for key in ("lava_entries", "deaths", "reached_target"):
        if int(rcon_side[key]) != int(server_side[key]):
            found.append(f"{key}: rcon {rcon_side[key]}, server {server_side[key]}")
    a, b = rcon_side["time_to_reach_s"], server_side["time_to_reach_s"]
    if a is not None and b is not None and abs(a - b) > TIME_TOLERANCE_S:
        found.append(f"time_to_reach_s: rcon {a}, server {b}")
    return found


def step_before(wall: float, steps: list[dict]) -> dict | None:
    """The last applied step at or before `wall`, which sent the input that led to it. A refused one sent none. Steps carry a local ISO time in `t`."""
    stamped = [(datetime.fromisoformat(s["t"]).timestamp(), s) for s in steps if s.get("t") and not s.get("refused")]
    earlier = [(t, s) for t, s in stamped if t <= wall]
    if not earlier:
        return None
    t, step = max(earlier, key=lambda pair: pair[0])
    return {"step": steps.index(step), "step_t": step["t"], "gap_s": round(wall - t, 2), "control": step.get("control"), "amount": step.get("amount"), "reason": step.get("reason")}
