"""An open session: the agent plays for minutes in a surveyed area of the normal world and walks to gold targets shown one at a time.

    python -m liveeval session --area liveeval/areas/NAME.json --seconds 600 --label L [--agent-args "..."] [--agent-cmd CMD] [--init FILE]
    python -m liveeval session --area FILE --seconds 600 --arm a.json b.json [--repeat 3]
    python -m liveeval session restore

The agent runs as `--session --init FILE --seconds N --log FILE` plus the arm's flags (the same arm files as `compare`). The evaluator shows
one target at a time: a 2 by 2 gold block set into the ground over the four surface blocks of a waypoint (`liveeval/area.py`). When the player
is within 2.5 blocks of its centre, the evaluator puts the surface blocks back and shows the next one, in the order of the area's waypoints and
back again. Positions are sampled by RCON as in `run.py`; the telemetry plugin's ticks score the run when they are there (see `session_score.py`).

World safety. The record in `logs/agent/live_session_changes.json` is written before any block is touched: first with the forceload box, then,
before each target is placed, with the blocks it will replace and their names (checked live a moment before). Putting a block back replaces only
a gold block, and the record is cleared only once every block holds its name again. A crash leaves the record, and the next session or
`session restore` puts the blocks back first. Restoring twice is the same as restoring once. Nothing else in the world is changed, but the time,
weather and difficulty are set to noon, clear and peaceful and set again at the end. The player's spawnpoint is moved to the area's start so a
death respawns there, and put back from its own record (`logs/agent/live_respawn.json`, written first) by the same restores.
While the agent waits out a rate limit the game is frozen (`pause.py`) and the record says so, so a restore unfreezes it. A session's times
are wall-clock and keep the paused time; `paused_s` says how much.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import shlex
import signal
import subprocess
import sys
import time
from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from liveeval import area as area_file
from liveeval import compare, pause, run, server_telemetry, survey, timings
from liveeval.area import Area
from liveeval.run import PLAYER, ROOT, WORLD_SETTINGS, Sample, write_atomic
from liveeval.scene import VERTICAL_FOV
from liveeval.session_score import Target, claim_stats, falls, fluid_seconds, gate, stuck_spans, target_stats, tour_index

SESSION_CHANGES = run.LOG_DIR / "live_session_changes.json"
DEFAULT_INIT = ROOT / "liveeval" / "objectives" / "gold-tour.txt"
TARGET_BLOCK = "gold_block"
REACH_NOTICE = "You reached the gold block."

Record = dict[str, Any]


class WorldMismatch(Exception):
    """The live world is not the one the area was surveyed on. Nothing was placed."""


class RestoreFailed(Exception):
    """A block did not take its name back. The record stays, so a later restore tries again."""


def write_record(record: Record) -> None:
    write_atomic(SESSION_CHANGES, json.dumps(record))


def mark_frozen(record: Record, frozen: bool) -> None:
    """Notes in the record that the agent's rate-limit wait froze the game, so a restore after a crash unfreezes it."""
    record["frozen"] = frozen
    write_record(record)


def read_record() -> Record | None:
    return json.loads(SESSION_CHANGES.read_text()) if SESSION_CHANGES.exists() else None


def box_args(box: Sequence[int]) -> str:
    return "{} {} {} {}".format(*box)


def restore_cells(rcon, cells: list[list]) -> None:
    """Puts each recorded block back. A cell that holds its name is left alone, a gold block is replaced, and anything else is somebody
    else's change and is left alone with a warning. Raises RestoreFailed if a replaced block does not read back as its name."""
    for x, y, z, name in cells:
        if survey.block_test(rcon, x, y, z, name):
            continue
        if not survey.block_test(rcon, x, y, z, TARGET_BLOCK):
            print(f"{x} {y} {z} holds neither {name} nor {TARGET_BLOCK}; left as it is", file=sys.stderr)
            continue
        rcon.command(f"fill {x} {y} {z} {x} {y} {z} minecraft:{name} replace minecraft:{TARGET_BLOCK}")
        if not survey.block_test(rcon, x, y, z, name):
            raise RestoreFailed(f"{x} {y} {z} did not take {name} back")


def remove_target(rcon, record: Record) -> None:
    placed = record["placed"]
    if placed:
        restore_cells(rcon, placed["cells"])
        record["placed"] = None
        write_record(record)


def restore_session(rcon) -> None:
    """Undoes what a session left: the gold block shown, then the forceload, then the session record, then the player's spawnpoint from its own
    record. Does nothing for a record that is not there."""
    try:
        restore_blocks(rcon)
    finally:
        run.restore_respawn(rcon)


def restore_blocks(rcon) -> None:
    record = read_record()
    if record is None:
        return
    if record.get("frozen"):
        rcon.command(pause.UNFREEZE)
    rcon.command(f"forceload add {box_args(record['box'])}")  # the blocks to restore must be loaded
    remove_target(rcon, record)
    rcon.command(f"forceload remove {box_args(record['box'])}")
    SESSION_CHANGES.unlink(missing_ok=True)


def check_area(rcon, area: Area) -> None:
    """Raises WorldMismatch unless the world seed and every surveyed surface block are as the area says."""
    seed = survey.world_seed(rcon)
    if seed != area.world_seed:
        raise WorldMismatch(f"the world's seed is {seed}, the area was surveyed on {area.world_seed}")
    differ = [f"waypoint {i} at {cell}: not {name}" for i, w in enumerate(area.waypoints) for cell, name in zip(w.cells, w.blocks) if not survey.block_test(rcon, *cell, name)]
    if differ:
        raise WorldMismatch(f"{len(differ)} surveyed blocks differ from the live world, nothing was placed. First: {'; '.join(differ[:3])}")


class Tour:
    """The targets of one session, one shown at a time, and the target log `targets.jsonl`, which is rewritten whole on every change."""

    def __init__(self, area: Area, record: Record, path: Path) -> None:
        self.area, self.record, self.path, self.targets = area, record, path, []

    def flush(self) -> None:
        write_atomic(self.path, "".join(json.dumps(t.row()) + "\n" for t in self.targets))

    @property
    def shown(self) -> Target:
        return self.targets[-1]

    def show_next(self, rcon) -> None:
        """Checks the waypoint's blocks live, records them, then replaces them with gold."""
        index = len(self.targets)
        number = tour_index(index, len(self.area.waypoints))
        w = self.area.waypoints[number]
        for cell, name in zip(w.cells, w.blocks):
            if not survey.block_test(rcon, *cell, name):
                raise WorldMismatch(f"waypoint {number} at {cell} is no longer {name}")
        self.record["placed"] = {"waypoint": number, "cells": [[*cell, name] for cell, name in zip(w.cells, w.blocks)]}
        write_record(self.record)
        x, y, z = w.cells[0]
        rcon.command(f"fill {x} {y} {z} {x + 1} {y} {z + 1} minecraft:{TARGET_BLOCK}")
        self.targets.append(Target(index, number, w.cells, w.centre, time.time()))
        self.flush()

    def reached(self, rcon, wall: float) -> None:
        self.targets[-1] = replace(self.shown, reached_wall=wall)
        self.flush()
        remove_target(rcon, self.record)

    def within(self, x: float, z: float) -> bool:
        return math.dist((x, z), self.shown.centre) <= run.REACHED_WITHIN


def tick_samples(ticks: list[dict], clock: server_telemetry.ClockOffset, started_wall: float) -> list[Sample]:
    """The player's server ticks as samples, from the agent's start on."""
    samples = [Sample(server_telemetry.wall_time(e, clock) - started_wall, e["x"], e["y"], e["z"]) for e in ticks]
    return [s for s in samples if s.t >= 0]


def mode_of(agent_args: Sequence[str]) -> str | None:
    args = list(agent_args)
    return args[args.index("--mode") + 1] if "--mode" in args and args.index("--mode") + 1 < len(args) else None


def make_run_id(area: Area, label: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]", "-", f"{run.run_stamp()}-session-{area.name}-{label}")


def fetch_server(server_run, stop_reply: dict | None, unavailable: str | None, run_dir: Path) -> tuple[str, list[dict]]:
    """(status, the run's server events). The events are empty unless the status is "ok"."""
    if server_run is None:
        return f"off: {unavailable}", []
    if stop_reply is None:
        return "run was not closed, events not fetched", []
    try:
        text = server_telemetry.fetch_events(server_run.run_id)
    except (server_telemetry.Unavailable, subprocess.SubprocessError) as error:
        return f"fetch failed: {error}", []
    (run_dir / "server.jsonl").write_text(text)
    return "ok", server_telemetry.parse_events(text)


@dataclass
class Played:
    """What one session left behind for scoring. `deaths` is the scoreboard's count, the fallback when the server's events are missing."""

    run_id: str
    run_dir: Path
    tour: Tour
    samples: list[Sample] = field(default_factory=list)
    agent: subprocess.Popen | None = None
    started_wall: float = 0.0
    end_wall: float = 0.0
    deaths: int = 0
    server_run: server_telemetry.ServerRun | None = None
    server_stop: dict | None = None
    server_unavailable: str | None = None
    failure: str | None = None  # set when the session ended early for a reason that is not the agent's
    announce_reach: bool = False
    pauses: pause.Pauses | None = None


def stop_agent(agent: subprocess.Popen) -> None:
    agent.terminate()
    agent.wait()
    if agent.stdout:
        agent.stdout.close()


def run_session(area: Area, arm: compare.Arm, seconds: float, init_file: Path = DEFAULT_INIT, context: dict | None = None, run_id: str | None = None, announce_reach: bool = False) -> dict:
    """Runs the agent in the area for `seconds`, scores it and puts every block back. Raises WorldMismatch before placing anything if the world differs
    from the survey. A change to the world during the session ends it early with `status` "world-changed" in the result, scored up to then. Raises
    RunFailed when the agent leaves no outcome line (the run directory and its result.json stay)."""
    run_id = run_id or make_run_id(area, arm.label)
    run_dir = run.RUNS_DIR / run_id
    context = {"label": arm.label, "session": True, "area": area.name, "area_digest": area.digest, **(context or {})}
    record: Record = {"area": area.name, "box": list(area.box), "placed": None}
    played = Played(run_id, run_dir, Tour(area, record, run_dir / "targets.jsonl"), announce_reach=announce_reach)
    tour = played.tour
    with run.arena_lock(), run.Rcon() as rcon:
        run_dir.mkdir(parents=True)
        restore_session(rcon)
        write_record(record)  # before the forceload, so a crash from here on leaves a record that undoes it
        rcon.command(f"forceload add {box_args(area.box)}")
        try:
            check_area(rcon, area)
            rcon.command("scoreboard objectives add deaths deathCount")
            rcon.command("gamerule immediate_respawn true")  # the bridge cannot click Respawn
            for command in WORLD_SETTINGS:
                rcon.command(command)
            run.heal(rcon)
            pose = area.start
            rcon.command(f"tp {PLAYER} {pose.x:g} {pose.y:g} {pose.z:g} {pose.yaw} {pose.pitch}")
            run.set_respawn(rcon, pose)
            tour.show_next(rcon)
            time.sleep(1)
            try:
                played.server_run = server_telemetry.start_run(rcon, server_telemetry.run_id_for(run_dir))
            except server_telemetry.Unavailable as unavailable:
                print(f"server telemetry off: {unavailable}", file=sys.stderr)
                played.server_unavailable = str(unavailable)
            with (run_dir / "agent.stderr.log").open("w") as stderr, (run_dir / "positions.jsonl").open("w", buffering=1) as positions:
                try:
                    played.agent = subprocess.Popen(
                        run.agent_command(arm.agent_cmd, ["--session", "--init", str(init_file), "--seconds", str(seconds), "--log", str(run_dir / "steps.jsonl")], arm.agent_args),
                        stdout=subprocess.PIPE,
                        stderr=stderr,
                        text=True,
                        cwd=ROOT,
                        env=run.run_dir_env(run_dir, context),
                    )
                except OSError as error:
                    raise run.RunFailed(f"agent did not start: {error}") from error
                started = time.monotonic()
                played.started_wall = time.time()
                played.pauses = pause.Pauses(run_dir / "events.jsonl", lambda frozen: mark_frozen(record, frozen), time.monotonic)
                positions.write(json.dumps({"started_wall": played.started_wall}) + "\n")
                try:
                    while played.agent.poll() is None:
                        sample = Sample(time.monotonic() - started, *run.read_position(rcon))
                        played.samples.append(sample)
                        positions.write(json.dumps({"t": round(sample.t, 2), "x": round(sample.x, 2), "y": round(sample.y, 2), "z": round(sample.z, 2)}) + "\n")
                        if tour.within(sample.x, sample.z):
                            tour.reached(rcon, time.time())
                            if announce_reach:
                                rcon.command(f"tellraw {PLAYER} {json.dumps({'text': REACH_NOTICE})}")
                            tour.show_next(rcon)
                        played.pauses.poll(rcon)
                        time.sleep(run.SAMPLE_S)
                except WorldMismatch as changed:  # a sheep ate the grass, say: the session ends here, scored up to now, and the world is restored below
                    played.failure = f"world changed during the session: {changed}"
                    stop_agent(played.agent)
                played.pauses.end(rcon)
            played.end_wall = time.time()
            if played.server_run:
                played.server_stop = run.stop_server_run(rcon)
            played.deaths = run.death_count(rcon)
        finally:
            with run.Rcon() as cleanup:  # not the polling connection, which Ctrl-C or a dropped connection may have cut
                try:
                    if played.agent is not None and played.agent.poll() is None:
                        stop_agent(played.agent)
                    if played.pauses is not None:
                        played.pauses.end(cleanup)
                    if played.server_run and not played.server_stop:
                        run.stop_server_run(cleanup)
                    cleanup.command(f"tp {PLAYER} {run.SPAWN_POSE}")
                    restore_session(cleanup)
                finally:
                    for command in (*WORLD_SETTINGS, "gamerule immediate_respawn false", "scoreboard objectives remove deaths"):
                        cleanup.command(command)
    return finish(area, arm, seconds, played)


def finish(area: Area, arm: compare.Arm, seconds: float, played: Played) -> dict:
    """Scores the finished session and writes result.json. The world is already restored; everything read here is on disk or in memory."""
    run_dir, tour, started_wall = played.run_dir, played.tour, played.started_wall
    log, events_file = run_dir / "steps.jsonl", run_dir / "events.jsonl"
    status, events = fetch_server(played.server_run, played.server_stop, played.server_unavailable, run_dir)
    server = played.server_run if status == "ok" and played.server_run else None
    ticks = [e for e in events if e.get("player") == PLAYER and e["type"] == "tick"]
    summary = server_telemetry.summarize_player(events, PLAYER, server.clock, started_wall) if server else {}
    scored = tick_samples(ticks, server.clock, started_wall) if server else played.samples
    spans, longest = stuck_spans(scored)
    stats = target_stats(tour.targets, started_wall, played.end_wall)
    deaths = summary["deaths"] if server else played.deaths
    result = {
        "session": True,
        "area": area.name,
        "area_digest": area.digest,
        "world_seed": area.world_seed,
        "set": run.SET.name,
        "label": arm.label,
        "mode": mode_of(arm.agent_args),
        "agent_args": list(arm.agent_args),
        "agent_cmd": list(arm.agent_cmd),
        "seconds": seconds,
        "announce_reach": played.announce_reach,
        "run_s": round(played.end_wall - started_wall, 1),
        "paused_s": round(played.pauses.paused_s(), 1) if played.pauses else 0.0,
        "vertical_fov": VERTICAL_FOV,
        "run_id": played.run_id,
        "run_dir": str(run_dir),
        "log": str(log),
        "score_source": "server" if server else "rcon",
        "server": {"status": status} | ({k: summary[k] for k in ("clock_offset_s", "clock_rtt_ms", "death_causes", "damage_taken", "samples")} if server else {}),
        **stats,
        "stuck_spans": [s.row() for s in spans],
        "longest_stay_s": round(longest, 1),
        "falls": falls(scored),
        "deaths": deaths,
        "lava_entries": summary.get("lava_entries"),
        "damage_by_cause": summary.get("damage_by_cause"),
        "fluid_s": fluid_seconds(ticks) if server else None,
        "claims": claim_stats(run.claim_walls(events_file) if events_file.exists() else [], tour.targets, scored, started_wall),
        "timings": timings.main_spans(run_dir),
        "rate_limited_calls": run.rate_limited_calls(run_dir),
    }
    if played.failure:
        result |= {"status": "world-changed", "outcome": None, "failure": played.failure}
    else:
        try:
            result["outcome"] = run.agent_outcome_line(played.agent, run_dir / "agent.stderr.log")
            result["status"] = run.result_status({**result, "agent_outcome": result["outcome"]})
        except run.RunFailed as failed:
            result |= {"status": "agent-failed", "outcome": None, "failure": str(failed)}
    complete = (
        result["status"] == "ok"
        and result["outcome"] == "time"
        and played.end_wall - started_wall >= seconds
        and server is not None
    )
    result["gate"] = gate(spans, deaths, stats["targets_per_10min"], complete=complete)
    try:
        result["steps"] = run.log_stats(str(log)) if log.exists() and log.read_text().strip() else None
    except (KeyError, ValueError, IndexError, TypeError) as error:
        result["steps"] = {"error": f"step log unreadable: {type(error).__name__}: {error}"}
    (run_dir / "result.json").write_text(json.dumps(result))
    run.index_run(run_dir)
    if result["status"] == "agent-failed":
        raise run.RunFailed(result["failure"])
    return result


def arms_of(args: argparse.Namespace) -> list[compare.Arm]:
    if args.arm:
        if args.label or args.agent_args or args.agent_cmd:
            raise SystemExit("--arm files give the label, command and flags; leave --label, --agent-args and --agent-cmd out")
        return [compare.load_arm(path) for path in args.arm]
    cmd = shlex.split(args.agent_cmd) if args.agent_cmd else run.DEFAULT_AGENT_CMD
    return [compare.Arm(run.agent_label(cmd, args.label), tuple(cmd), tuple(shlex.split(args.agent_args or "")))]


def main(argv: list[str]) -> None:
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))  # so a kill still runs the restore in `finally`
    if argv[:1] == ["restore"]:
        with run.arena_lock(), run.Rcon() as rcon:
            restore_session(rcon)
        return
    parser = argparse.ArgumentParser(prog="python -m liveeval session", description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("--area", type=Path, required=True, help="an area file from `python -m liveeval survey`")
    parser.add_argument("--seconds", type=float, required=True)
    parser.add_argument("--label", help="names the agent in the run id and the result")
    parser.add_argument("--agent-args", help='extra agent flags, e.g. "--mode cruise --instinct decider"')
    parser.add_argument("--agent-cmd", help="the agent to score, run from the repository root (default: the async agent)")
    parser.add_argument("--arm", nargs="+", type=Path, help="arm JSON files, as `compare` takes them; each runs one session")
    parser.add_argument("--repeat", type=int, default=1, help="with --arm: run the whole list this many times")
    parser.add_argument("--init", type=Path, default=DEFAULT_INIT, help="the opening message of the session")
    parser.add_argument("--announce-reach", action="store_true", help="an experiment, off by default: the server writes a chat line to the player at each reach")
    args = parser.parse_args(argv)
    area = area_file.load(args.area)
    init = args.init.resolve()
    if not init.exists():
        raise SystemExit(f"--init: {init} does not exist")
    for _ in range(args.repeat):
        for arm in arms_of(args):
            try:
                run.wait_for_models(arm.agent_cmd, arm.agent_args)
            except run.RateLimited as limited:
                raise SystemExit(f"not run: {limited}") from None
            result = run_session(area, arm, args.seconds, init, announce_reach=args.announce_reach)
            print(json.dumps(result), flush=True)
            if read_record() is not None:
                raise SystemExit("the session left its record in place: restore the world (`session restore`) before another session")
