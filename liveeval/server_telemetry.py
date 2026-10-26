"""Evaluator-side client for the lamo-telemetry server plugin (server-plugin/lamo-telemetry).

Marks runs over RCON and pulls the run file over ssh for the evaluator's scoring. The agent never sees any of this.
"""

from __future__ import annotations

import json
import re
import shlex
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path

import site_env

REPO_ROOT = Path(__file__).resolve().parent.parent

CLOCK_PINGS = 5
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
    return [json.loads(line) for line in text.split("\n") if line.strip()]
