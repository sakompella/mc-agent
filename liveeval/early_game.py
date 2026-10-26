"""Early-game tasks: make a crafting table, make a stone pickaxe. An agent or a human plays them in the `early_game` scene family.

    python -m liveeval early_game:<seed> --task table|pickaxe [--seconds N] [--label NAME] [--agent-args "..."]   (the programming agent, programming_agent.py)
    python -m liveeval early_game:<seed> --task table|pickaxe --human human_a [--seconds N]

`run_task` also plays the reach task (`reach.py`), and sends a planned user message or kill (`interventions.py`).

The objective is two or three plain words and no hint. The evaluator scores over RCON and the player never sees it: it polls what the
player carries and which advancements it holds about once a second, and the task is done when the player has its item or advancement.
Time to done, and the time each milestone of the chain was first seen, are in seconds after the contestant started and as fine as the poll,
less the time the game was frozen while the agent waited out a rate limit (`pause.py`); the time cap counts the same way.
An item made and used up inside one poll (a log turned into planks) can be missed; the advancements that cobblestone, the table and the
stone pickaxe grant stay true, so those three are not.

A run clears the player's inventory and revokes every advancement first, so a human plays under a test name (`human_` and 1 to 10 lowercase
letters or digits), never as a real player. The server is offline-mode, so the run whitelists that name and removes it afterwards only if it
added it, tells the human how to join, and starts once the name is on the server.
The arena, the spawnpoint and the world settings are put back with `run.py`; the game mode stays survival. The arena is a larger
region than the box (`REGION`: 24 blocks under it, 8 over it and 8 round it), because the player can dig, build and walk out; the result says whether
it was ever outside (`left_region`). What is not put back is listed in docs/LIVE_TESTS.md.
The agent is stopped when the task is done, so its model calls and inputs count up to that moment.
The server's telemetry for the run is kept as `server.jsonl` (`server_recording`).
"""

from __future__ import annotations

import argparse
import contextlib
import dataclasses
import json
import re
import shlex
import subprocess
import sys
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import NamedTuple, Protocol, cast

import site_env

from liveeval import client_options, interventions, pause, programming_agent, reach, run, run_record, server_telemetry
from liveeval.interventions import Interventions
from liveeval.reach import ReachTask
from liveeval.run import WORLD_SETTINGS
from liveeval.scene import ARENA_BOX, TARGETLESS, Scene
from liveeval.tasks import MILESTONES, TASKS, Milestone, Task

POLL_S = 1.0
DEPTH_BELOW_FLOOR = 24  # blocks under the floor row. A guess, not measured: more than a 30-minute pickaxe run should dig (docs/LIVE_TESTS.md says why)
HEIGHT_ABOVE_BOX = 8  # blocks backed up over the box top, for a pillar or a tower
MARGIN = 8  # blocks backed up round the box
SETTLE_S = 1.0  # after the scene is built, as `run_scene` waits, so the client has the blocks before the contestant starts
UNFINISHED_ENDS = ("killed", "stopped")  # `watch` ends after which the contestant is not told the run is over: a planned kill, Ctrl-C


def restored_region(box: run.Box = ARENA_BOX) -> run.Box:
    """What an early-game run backs up and restores: the arena box, `DEPTH_BELOW_FLOOR` blocks under it, `HEIGHT_ABOVE_BOX` over it and `MARGIN` round it.
    ARENA_BOX itself stays as it is, because every scene digest depends on it."""
    x0, y0, z0, x1, y1, z1 = box
    return x0 - MARGIN, y0 - DEPTH_BELOW_FLOOR, z0 - MARGIN, x1 + MARGIN, y1 + HEIGHT_ABOVE_BOX, z1 + MARGIN


REGION = restored_region()
RESTORATION = run_record.Restoration(method="region-clone", region=list(REGION), world_settings=list(WORLD_SETTINGS))
VERIFIER_REVISION = 1  # bump when how a milestone is seen changes; the poll and the milestones table are in the digest already
VERIFIER = f"early_game-{run_record.digest([VERIFIER_REVISION, POLL_S, [dataclasses.asdict(milestone) for milestone in MILESTONES]])}"


class StartNotClean(Exception):
    """The player still held a milestone after the clear, so a score would not be its own."""


FOUND = re.compile(r"Found (\d+) matching item\(s\) on player")


def count_item(rcon, player: str, item: str) -> int:
    """How many of `item` the player carries, from `clear` with a count of 0, which removes nothing."""
    reply = rcon.command(f"clear {player} {item} 0")
    if found := FOUND.search(reply):
        return int(found.group(1))
    if "No items were found" in reply:
        return 0
    if "No player was found" in reply:
        raise run.PlayerOffline(f"{player} is not on the server")
    raise run.UnexpectedReply(f"the count of {item} on {player} is not in this reply: {reply[:200]}")


def has_advancement(rcon, player: str, advancement: str) -> bool:
    reply = rcon.command(f"execute if entity @a[name={player},advancements={{{advancement}=true}}]")
    if reply.startswith("Test passed"):
        return True
    if reply.startswith("Test failed"):
        return False
    raise run.UnexpectedReply(f"the advancement {advancement} of {player} is not in this reply: {reply[:200]}")


def reached(rcon, player: str, milestone: Milestone) -> bool:
    return count_item(rcon, player, milestone.item) > 0 or (milestone.advancement is not None and has_advancement(rcon, player, milestone.advancement))


@dataclass
class Progress:
    """When each milestone was first seen, in seconds after the start."""

    seen: dict[str, float]

    def poll(self, rcon, player: str, at: float) -> None:
        for milestone in MILESTONES:
            if milestone.name not in self.seen and reached(rcon, player, milestone):
                self.seen[milestone.name] = round(at, 1)

    def done(self, task: Task) -> bool:
        return task.goal.name in self.seen


class Scoring(Protocol):
    """How a run is scored as it goes: fed the player's position every `poll_s` seconds of play, it says when the run is over and what it scored.
    `verifier` names the version of how it scores, for the trial description."""

    poll_s: float
    verifier: str

    def poll(self, rcon, player: str, at: float, position: tuple[float, float, float]) -> None: ...

    def end(self, at: float) -> str | None:
        """`done`, `stalled`, or None while the run goes on."""
        ...

    def fields(self) -> dict:
        """The verifier's fields of its own: `done`, `time_to_done_s`, `milestones` and any others."""
        ...


@dataclass
class Milestones:
    """An early-game task's scoring: done at its goal, never stalled."""

    task: Task
    progress: Progress = dataclasses.field(default_factory=lambda: Progress({}))
    poll_s: float = POLL_S
    verifier: str = VERIFIER

    def poll(self, rcon, player: str, at: float, position: tuple[float, float, float]) -> None:
        self.progress.poll(rcon, player, at)

    def end(self, at: float) -> str | None:
        return "done" if self.progress.done(self.task) else None

    def fields(self) -> dict:
        return {"done": self.progress.done(self.task), "time_to_done_s": self.progress.seen.get(self.task.goal.name), "milestones": self.progress.seen}


def scoring(task: Task | ReachTask, scene: Scene) -> Scoring:
    return reach.Reach(scene, task) if isinstance(task, ReachTask) else Milestones(task)


def prepare_player(rcon, player: str) -> None:
    """Gives every run the same start: survival, noon, peaceful, full health, nothing carried, no advancement. Raises StartNotClean when the clear did not take."""
    run.park_and_heal(rcon, player)
    for command in (*WORLD_SETTINGS, f"gamemode survival {player}", f"clear {player}", f"advancement revoke {player} everything"):
        rcon.command(command)
    held = Progress({})
    held.poll(rcon, player, 0)
    if held.seen:
        raise StartNotClean(f"{player} still has {sorted(held.seen)} after the clear")


class Contestant(Protocol):
    """Whoever plays the task: an agent the evaluator runs, or a human at the game."""

    label: str
    player: str

    def admitted(self, rcon, task: Task, clock: Callable[[], float], sleep: Callable[[float], None]) -> contextlib.AbstractContextManager:
        """Held for the whole run, before the player is touched: lets the contestant onto the server and has it there."""
        ...

    def start(self, task: Task, seconds: float, run_dir: Path) -> None: ...

    def pause_events(self, run_dir: Path) -> Path:
        """The file its `rate-limit-wait` and `rate-limit-resume` lines go to (`pause.py`)."""
        ...

    def ended(self) -> bool:
        """Whether it stopped on its own."""
        ...

    def finish(self) -> None:
        """The run is over and scored: lets it end by itself, after an agent's post-run turn."""
        ...

    def stop(self) -> None: ...

    def agent(self, run_dir: Path) -> run_record.Agent:
        """Who played, as far as the run got."""
        ...

    def client(self) -> run_record.Client:
        """The client it plays through, as that client reports itself before the run starts."""
        ...

    def settings(self, run_dir: Path) -> run_record.AgentSettings | None:
        """What its agent runs with, as fixed when `start` returned; unknown before. None when no agent runs."""
        ...

    def manifest(self) -> run_record.ManifestRead | None:
        """The manifest its settings were read from, once `start` returned. None when no agent runs."""
        ...

    def report(self, run_dir: Path) -> dict:
        """Result fields of its own. Called after the arena is restored. Raises RunFailed when an agent left no score."""
        ...


TEST_NAME = re.compile(r"human_[a-z0-9]{1,10}")
JOIN_WAIT_S = 300.0


def is_online(rcon, player: str) -> bool:
    reply = rcon.command(f"execute if entity @a[name={player}]")
    if reply.startswith("Test passed"):
        return True
    if reply.startswith("Test failed"):
        return False
    raise run.UnexpectedReply(f"whether {player} is online is not in this reply: {reply[:200]}")


def whitelisted(reply: str) -> list[str]:
    """The names in the reply to `whitelist list`: "There are 2 whitelisted players: a, b" or "There are no whitelisted players"."""
    return [name.strip() for name in reply.partition(":")[2].split(",") if name.strip()]


@dataclass
class Human:
    """A person at the game. `player` is a test name, because a run clears the player's inventory and advancements and does not give them back."""

    player: str
    label: str = "human"

    def __post_init__(self) -> None:
        if not TEST_NAME.fullmatch(self.player):
            raise ValueError(
                f"--human takes a test name, not {self.player!r}: human_ and 1 to 10 lowercase letters or digits, for example human_a. "
                "A run clears the player's inventory and advancements and does not restore them, so a real player's name would lose their progress."
            )

    @contextlib.contextmanager
    def admitted(self, rcon, task: Task, clock: Callable[[], float], sleep: Callable[[float], None]) -> Iterator[None]:
        """Whitelists the player unless it is already, says how to join, waits up to JOIN_WAIT_S for it to be on the server, and removes it
        from the whitelist at the end only if this run added it. Removing it kicks the player, as the server enforces the whitelist."""
        added = self.player not in whitelisted(rcon.command("whitelist list"))
        if added:
            rcon.command(f"whitelist add {self.player}")
        try:
            host, port = site_env.server_address()
            print(
                f"Connect to the server at {host}:{port} with the username {self.player} (offline mode: no account needed, any launcher, Minecraft 1.21.11).\n"
                f"The objective: {task.objective}\n"
                "The run starts when you are on the server. It clears your inventory and advancements, puts you in survival, and ends when you have it, "
                "when the time is up, or at Ctrl-C.",
                file=sys.stderr,
                flush=True,
            )
            waited = clock()
            while not is_online(rcon, self.player):
                if clock() - waited >= JOIN_WAIT_S:
                    raise run.PlayerOffline(f"{self.player} did not join within {JOIN_WAIT_S:g} s")
                sleep(POLL_S)
            message = {"text": f"Objective: {task.objective} The run ends when you have it, or at the time limit.", "color": "yellow"}
            rcon.command(f"tellraw {self.player} {json.dumps(message)}")
            yield
        finally:
            if added:
                try:
                    with run.Rcon() as fresh:
                        fresh.command(f"whitelist remove {self.player}")
                except OSError as error:
                    print(f"whitelist remove failed, {self.player} is still whitelisted: {error}", file=sys.stderr, flush=True)

    def start(self, task: Task, seconds: float, run_dir: Path) -> None:
        print(f"{self.player}: {task.objective}  ({seconds:g} s; Ctrl-C ends it early)", file=sys.stderr, flush=True)

    def pause_events(self, run_dir: Path) -> Path:
        return run_dir / "events.jsonl"

    def ended(self) -> bool:
        return False

    def finish(self) -> None:
        pass

    def stop(self) -> None:
        pass

    def agent(self, run_dir: Path) -> run_record.Agent:
        return run_record.agent_record("human", self.label, [], [], None, None)

    def client(self) -> run_record.Client:
        return run_record.UNKNOWN_CLIENT

    def settings(self, run_dir: Path) -> run_record.AgentSettings | None:
        return None

    def manifest(self) -> run_record.ManifestRead | None:
        return None

    def report(self, run_dir: Path) -> dict:
        return {}


def server_versions(rcon) -> run_record.Server:
    """What the server reports of itself over RCON, in `/lamo run status`: Paper's version and the telemetry plugin's release and jar."""
    try:
        status = server_telemetry.command(rcon, "run status")
    except server_telemetry.Unavailable:
        status = {}
    return run_record.Server(paper=status.get("server_version"), telemetry_plugin=status.get("plugin_version"), telemetry_plugin_sha256=status.get("plugin_sha256"))


class Watched(NamedTuple):
    end: str
    run_s: float
    left_region_s: float | None  # when the player was first seen outside `REGION`, as the scored times are


def watch(rcon, score: Scoring, player: str, seconds: float, ended: Callable[[], bool], pauses: pause.Pauses, sleep: Callable[[float], None], steps: Interventions, region: run.Box | None = REGION) -> Watched:
    """Polls every `score.poll_s` until it ends the run (`done`, or `stalled`), `seconds` of play have passed (`time`), the contestant
    stopped by itself (`contestant-ended`, after one last poll), the planned kill (`killed`) or Ctrl-C (`stopped`). Each poll takes the
    planned steps that are due (`interventions.py`) after it scored. Each poll also freezes or unfreezes the game as the agent's
    rate-limit pauses say (`pause.py`). Returns how it ended, the seconds it played and when the player was first outside the restored region
    (never without one), in seconds of play after the start of `pauses`: paused time is left out, as it is from what `score` is fed."""
    left = None

    def played() -> float:
        return pauses.unpaused(pauses.clock() - pauses.started)

    try:
        while True:
            over, tick, at = ended(), pauses.clock(), played()
            pauses.poll(rcon)
            position = run.read_position(rcon, player)
            score.poll(rcon, player, at, position)
            if left is None and region is not None and not run.contains(region, *position):
                left = round(at, 1)
            if end := score.end(at):
                return Watched(end, played(), left)
            if steps.due(at):
                return Watched("killed", played(), left)
            if over:
                return Watched("contestant-ended", played(), left)
            if played() >= seconds:
                return Watched("time", played(), left)
            sleep(max(0.0, score.poll_s - (pauses.clock() - tick)))
    except KeyboardInterrupt:
        return Watched("stopped", played(), left)


@contextlib.contextmanager
def server_recording(rcon, run_dir: Path) -> Iterator[dict]:
    """Records the server's telemetry for the run (the player's position every sample, deaths, damage) into `run_dir/server.jsonl`.
    Yields the result's `server` entry, filled in when the recording ends: `status` and the clock offset that puts the server's times on this
    machine's clock. Without the plugin the run goes on unrecorded."""
    try:
        server_run = server_telemetry.start_run(rcon, server_telemetry.run_id_for(run_dir))
    except server_telemetry.Unavailable as error:
        yield {"status": f"unavailable: {error}"}
        return
    server = {"status": "recording", "clock_offset_s": round(server_run.clock.seconds, 4), "clock_rtt_ms": round(server_run.clock.rtt_ms, 1)}
    try:
        yield server
    finally:
        try:
            with run.Rcon() as stopping:  # not the polling connection, which Ctrl-C may have cut mid-reply
                server_telemetry.stop_run(stopping)
            (run_dir / "server.jsonl").write_text(server_telemetry.fetch_events(server_run.run_id))
            server["status"] = "ok"
        except (server_telemetry.Unavailable, subprocess.SubprocessError) as error:
            server["status"] = f"unavailable: {error}"


def put_back(contestant: Contestant, pauses: pause.Pauses | None) -> None:
    """Stops the contestant, then unfreezes the game and puts the player, the arena and the world settings back over a new connection: the one that
    polled may have been cut by Ctrl-C or an error in the middle of a reply. Every step runs even when an earlier one raises."""
    try:
        contestant.stop()
    finally:
        with run.Rcon() as rcon:
            if pauses is not None:
                pauses.end(rcon)
            for player in dict.fromkeys((contestant.player, run.PLAYER)):
                rcon.command(f"tp {player} {run.SPAWN_POSE}")
            rcon.command(f"clear {contestant.player}")  # what the run gave or made is not carried into later runs
            try:
                run.restore_world(rcon)
            finally:
                try:
                    run.restore_respawn(rcon, contestant.player, forget_if_offline=contestant.player != run.PLAYER)
                finally:
                    for command in (*WORLD_SETTINGS, "scoreboard objectives remove deaths"):
                        rcon.command(command)


def run_task(scene: Scene, task: Task | ReachTask, contestant: Contestant, seconds: float | None = None, run_id: str | None = None, clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep, plan: tuple[interventions.Step, ...] = ()) -> dict:
    """Builds the scene, puts the player on its start with nothing, starts the contestant, scores until the task is done or stalled, the time is
    up or the contestant ends, and puts the arena back. Writes the run record and the result row of it, and returns the row (`run_record`).
    Raises RunFailed when an agent leaves no score and StartNotClean when the clear did not take; an attempt that fails once its run
    directory is made leaves a failed run record. `plan` is sent to a contestant that takes messages and kills (`interventions.Steerable`)."""
    seconds = task.seconds if seconds is None else seconds
    player = contestant.player
    score = scoring(task, scene)
    steps = Interventions(cast(interventions.Steerable, contestant) if plan else None, plan)
    planned = {"interventions": [step.planned() for step in plan]} if plan else {}
    run_id = run_id or run.make_run_id(scene, f"{task.name}-{contestant.label}")
    run_dir = run.RUNS_DIR / run_id
    scene_fields = {"scenario": run.scene_id(scene), "family": scene.family, "seed": scene.seed, "scene_digest": scene.digest}
    pauses = None
    started_at = None
    server_facts, client_facts = run_record.UNKNOWN_SERVER, run_record.UNKNOWN_CLIENT
    options_file = client_options.options_path(run.SET.name)
    options_before = None
    attempted = run_record.task_record(scene_fields, task.name, task.objective, seconds)

    def description() -> run_record.Description:
        """What is known of the attempt's conditions: the evaluator's part from before the contestant starts, the agent's once its manifest is read."""
        return run_record.Description(set=run.SET.name, server=server_facts, client=client_facts, agent=contestant.settings(run_dir), verifier=score.verifier, restoration=RESTORATION, agent_manifest=contestant.manifest(), **planned)

    def write_description() -> None:
        run_record.write_description(run_dir, run_record.Described(task=attempted, description=description()))

    try:
        with run.arena_lock(), run.Rcon() as rcon, contestant.admitted(rcon, task, clock, sleep):
            run_dir.mkdir(parents=True)
            started_at = run_record.utc_now()
            server_facts, client_facts = server_versions(rcon), contestant.client()
            options_before = client_options.expected(run.SET.name)
            write_description()
            run.save_world(rcon, region=REGION, shell=True)
            rcon.command("scoreboard objectives add deaths deathCount")
            rcon.command("gamerule immediate_respawn false")  # the death screen shows: the programming agent's runtime presses Respawn, a human clicks it
            try:
                if player != run.PLAYER:
                    rcon.command(f"tp {run.PLAYER} {run.PARK_POSE}")  # the agent's player is not left standing where the scene is built around a human
                prepare_player(rcon, player)
                run.build_scene(rcon, scene, player)
                run.set_respawn(rcon, scene.start, player)
                sleep(SETTLE_S)
                pauses = pause.Pauses(contestant.pause_events(run_dir), lambda frozen: run.mark_frozen(run.CHANGES, frozen), clock)
                with server_recording(rcon, run_dir) as server:
                    contestant.start(task, seconds, run_dir)
                    write_description()
                    watched = watch(rcon, score, player, seconds, contestant.ended, pauses, sleep, steps)
                with run.Rcon() as counting:  # not the polling connection, which Ctrl-C may have cut mid-reply
                    deaths = run.death_count(counting, player)
                options_changed = client_options.changed(options_before, client_options.read(options_file))
                unresumed = pauses.unresumed()  # before the post-run turn, whose rate limits do not count against the run
                if watched.end not in UNFINISHED_ENDS:
                    contestant.finish()
            finally:
                put_back(contestant, pauses)
        fields = {
            "task": task.name,
            "objective": task.objective,
            **scene_fields,
            "set": run.SET.name,
            "player": player,
            "run_id": run_id,
            "run_dir": str(run_dir),
            "seconds": seconds,
            "run_s": round(watched.run_s, 1),
            "paused_s": round(pauses.paused_s(), 1),
            "unresumed_wait": unresumed,
            "end": watched.end,
            **score.fields(),
            "deaths": deaths,
            "client_options_changed": options_changed,
            "region": list(REGION),
            "left_region": watched.left_region_s is not None,
            "left_region_s": watched.left_region_s,
            "server": server,
            **({"interventions": steps.sent} if plan else {}),
            **contestant.report(run_dir),
        }
    except Exception as error:
        if started_at is not None:
            run_record.write(run_dir, run_record.failed(attempted, contestant.agent(run_dir), run_id, player, run_dir, started_at, description(), error))
        raise
    record = run_record.scored(fields, contestant.agent(run_dir), started_at, run_record.utc_now(), description())
    run_record.write(run_dir, record)
    result = run_record.result(record)
    (run_dir / run_record.RESULT).write_text(json.dumps(result))
    return result


def run_cli(scene: Scene, args: argparse.Namespace) -> dict:
    """The `early_game:<seed>` and `cliff_ledge:<seed>` command line of `run.main`."""
    if scene.family in TARGETLESS and args.task not in TASKS:
        raise SystemExit(f"{scene.family} needs --task {'|'.join(TASKS)}")
    if scene.family not in TARGETLESS and args.task != "reach":
        raise SystemExit(f"{scene.family} needs --task reach")
    if args.stall_seconds is not None and args.task != "reach":
        raise SystemExit("--stall-seconds is for --task reach")
    if args.human and (args.agent_args or args.label or args.message_at or args.kill_at is not None):
        raise SystemExit("--human runs no agent: leave --agent-args, --label, --message-at and --kill-at out")
    try:
        plan = interventions.plan([interventions.parse_message(text) for text in args.message_at], None if args.kill_at is None else interventions.Kill(args.kill_at))
    except ValueError as error:
        raise SystemExit(str(error)) from error
    if args.task == "reach":
        task: Task | ReachTask = ReachTask() if args.stall_seconds is None else ReachTask(args.stall_seconds)
    else:
        task = TASKS[args.task]
    if args.human:
        try:
            contestant: Contestant = Human(args.human)
        except ValueError as error:
            raise SystemExit(str(error)) from error
    else:
        contestant = programming_agent.ProgrammingAgent(args.label or programming_agent.LABEL, tuple(shlex.split(args.agent_args)))
    return run_task(scene, task, contestant, args.seconds, plan=plan)
