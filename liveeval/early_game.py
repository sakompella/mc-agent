"""Early-game tasks: make a crafting table, make a stone pickaxe. An agent or a human plays them in the `early_game` scene family.

    python -m liveeval early_game:<seed> --task table|pickaxe [--seconds N] [--agent-cmd CMD --label NAME] [--agent-args "..."]
    python -m liveeval early_game:<seed> --task table|pickaxe --human human_a [--seconds N]
    python -m liveeval early_game:<seed> --task table|pickaxe --agent programming [--label NAME] [--agent-args "..."]   (programming_agent.py)

The objective is two or three plain words and no hint. The evaluator scores over RCON and the player never sees it: it polls what the
player carries and which advancements it holds about once a second, and the task is done when the player has its item or advancement.
Time to done, and the time each milestone of the chain was first seen, are in seconds after the contestant started and as fine as the poll,
less the time the game was frozen while the agent waited out a rate limit (`pause.py`); the time cap counts the same way.
An item made and used up inside one poll (a log turned into planks) can be missed; the advancements that cobblestone, the table and the
stone pickaxe grant stay true, so those three are not.

A run clears the player's inventory and revokes every advancement first, so a human plays under a test name (`human_` and 1 to 10 lowercase
letters or digits), never as a real player. The server is offline-mode, so the run whitelists that name and removes it afterwards only if it
added it, tells the human how to join, and starts once the name is on the server.
The arena, the spawnpoint and the world settings are put back as in `run.py` and `session.py`; the game mode stays survival. The arena is a larger
region than the box (`REGION`: 24 blocks under it, 8 over it and 8 round it), because the player can dig, build and walk out; the result says whether
it was ever outside (`left_region`). What is not put back is listed in docs/LIVE_TESTS.md.
The agent is stopped when the task is done, so its model calls and inputs count up to that moment.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import re
import shlex
import subprocess
import sys
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import NamedTuple, Protocol

from liveeval import pause, programming_agent, run
from liveeval.chat import whitelisted
from liveeval.run import PLAYER, ROOT, WORLD_SETTINGS, RunFailed
from liveeval.scene import ARENA_BOX, Scene
from liveeval.tasks import MILESTONES, TASKS, Milestone, Task

import site_env  # noqa: E402  (bench/ is on the path since `run` was imported)

POLL_S = 1.0
STOP_GRACE_S = 10.0  # how long a terminated agent may take to exit before it is killed
DEPTH_BELOW_FLOOR = 24  # blocks under the floor row. A guess, not measured: more than a 30-minute pickaxe run should dig (docs/LIVE_TESTS.md says why)
HEIGHT_ABOVE_BOX = 8  # blocks backed up over the box top, for a pillar or a tower
MARGIN = 8  # blocks backed up round the box. No more than area.ARENA_CLEARANCE, so the region's chunks are chunks no area may touch
SETTLE_S = 1.0  # after the scene is built, as `run_scene` waits, so the client has the blocks before the contestant starts


def restored_region(box: run.Box = ARENA_BOX) -> run.Box:
    """What an early-game run backs up and restores: the arena box, `DEPTH_BELOW_FLOOR` blocks under it, `HEIGHT_ABOVE_BOX` over it and `MARGIN` round it.
    ARENA_BOX itself stays as it is, because every scene digest depends on it."""
    x0, y0, z0, x1, y1, z1 = box
    return x0 - MARGIN, y0 - DEPTH_BELOW_FLOOR, z0 - MARGIN, x1 + MARGIN, y1 + HEIGHT_ABOVE_BOX, z1 + MARGIN


REGION = restored_region()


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

    def start(self, task: Task, seconds: float, run_dir: Path, context: dict) -> None: ...

    def pause_events(self, run_dir: Path) -> Path:
        """The file its `rate-limit-wait` and `rate-limit-resume` lines go to (`pause.py`)."""
        ...

    def ended(self) -> bool:
        """Whether it stopped on its own."""
        ...

    def stop(self) -> None: ...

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

    def start(self, task: Task, seconds: float, run_dir: Path, context: dict) -> None:
        print(f"{self.player}: {task.objective}  ({seconds:g} s; Ctrl-C ends it early)", file=sys.stderr, flush=True)

    def pause_events(self, run_dir: Path) -> Path:
        return run_dir / "events.jsonl"

    def ended(self) -> bool:
        return False

    def stop(self) -> None:
        pass

    def report(self, run_dir: Path) -> dict:
        return {"mode": "human"}


@dataclass
class Agent:
    """A command run as `run_scene` runs it: `<objective> --seconds N --log FILE`, then its flags."""

    label: str
    command: tuple[str, ...]
    args: tuple[str, ...] = ()
    player: str = PLAYER
    process: subprocess.Popen | None = None
    terminated: bool = False

    def admitted(self, rcon, task: Task, clock: Callable[[], float], sleep: Callable[[float], None]) -> contextlib.AbstractContextManager:
        return contextlib.nullcontext()

    def start(self, task: Task, seconds: float, run_dir: Path, context: dict) -> None:
        with (run_dir / "agent.stderr.log").open("w") as stderr:
            try:
                self.process = subprocess.Popen(
                    run.agent_command(self.command, [task.objective, "--seconds", str(seconds), "--log", str(run_dir / "steps.jsonl")], self.args),
                    stdout=subprocess.PIPE,
                    stderr=stderr,
                    text=True,
                    cwd=ROOT,
                    env=run.run_dir_env(run_dir, context),
                )
            except OSError as error:
                raise RunFailed(f"agent did not start: {error}") from error

    def pause_events(self, run_dir: Path) -> Path:
        return run_dir / "events.jsonl"

    def ended(self) -> bool:
        return self.process is not None and self.process.poll() is not None

    def stop(self) -> None:
        if self.process is None:
            return
        if self.process.poll() is None:
            self.process.terminate()
            self.terminated = True
        try:
            self.process.wait(STOP_GRACE_S)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()

    def report(self, run_dir: Path) -> dict:
        log = run_dir / "steps.jsonl"
        try:
            outcome = run.agent_outcome_line(self.process, run_dir / "agent.stderr.log")
        except RunFailed:
            if not self.terminated:
                raise
            outcome = None  # stopped by the evaluator and it said nothing: the score stands
        if not log.exists() or not log.read_text().strip():
            raise RunFailed("agent wrote no steps")
        try:
            steps = run.log_stats(str(log))
        except (KeyError, ValueError, IndexError, TypeError) as error:
            raise RunFailed(f"step log unreadable: {type(error).__name__}: {error}") from error
        return {
            "mode": "agent",
            "agent_cmd": list(self.command),
            "agent_args": list(self.args),
            "agent_outcome": outcome,
            "inputs_applied": steps["applied"],
            "inputs_refused": sum(steps["refusals"].values()),
            "rate_limited_calls": run.rate_limited_calls(run_dir),
            **model_use(run_dir / "calls.jsonl"),
        }


def recorded_cost(usage: object) -> float | None:
    if not isinstance(usage, dict):
        return None
    cost = usage["cost"].get("total") if isinstance(usage.get("cost"), dict) else usage.get("costUsd")
    return cost if isinstance(cost, (int, float)) else None


def model_use(calls: Path) -> dict:
    """What the run's `calls.jsonl` records: `mind_turns` is its lines of service `mind`, `model_calls` its lines by service, `cost_usd` the sum of
    the cost the calls recorded, None when none did. The mind records pi-ai's `usage.cost.total`; the controllers record `usage.costUsd`.
    All None for an agent that writes no such file."""
    if not calls.exists():
        return {"mind_turns": None, "model_calls": None, "cost_usd": None}
    lines = [json.loads(line) for line in calls.read_text().splitlines() if line.strip()]
    by_service: dict[str, int] = {}
    costs = [cost for line in lines if (cost := recorded_cost(line.get("usage"))) is not None]
    for line in lines:
        by_service[line["service"]] = by_service.get(line["service"], 0) + 1
    return {"mind_turns": by_service.get("mind", 0), "model_calls": by_service, "cost_usd": sum(costs) if costs else None}


class Watched(NamedTuple):
    end: str
    run_s: float
    seen: dict[str, float]
    left_region_s: float | None  # when the player was first seen outside `REGION`, as the milestones' times are


def watch(rcon, task: Task, player: str, seconds: float, ended: Callable[[], bool], pauses: pause.Pauses, sleep: Callable[[float], None]) -> Watched:
    """Polls until the task is done (`done`), `seconds` of play have passed (`time`), the contestant stopped by itself (`contestant-ended`, after one
    last poll) or Ctrl-C (`stopped`). Each poll also freezes or unfreezes the game as the agent's rate-limit pauses say (`pause.py`). Returns how
    it ended, the seconds it played, when each milestone was first seen and when the player was first outside the restored region, all in
    seconds of play after the start of `pauses`: paused time is left out."""
    progress, left = Progress({}), None

    def played() -> float:
        return pauses.unpaused(pauses.clock() - pauses.started)

    try:
        while True:
            over, tick, at = ended(), pauses.clock(), played()
            pauses.poll(rcon)
            progress.poll(rcon, player, at)
            if left is None and not run.contains(REGION, *run.read_position(rcon, player)):
                left = round(at, 1)
            if progress.done(task):
                return Watched("done", played(), progress.seen, left)
            if over:
                return Watched("contestant-ended", played(), progress.seen, left)
            if played() >= seconds:
                return Watched("time", played(), progress.seen, left)
            sleep(max(0.0, POLL_S - (pauses.clock() - tick)))
    except KeyboardInterrupt:
        return Watched("stopped", played(), progress.seen, left)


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
                    for command in (*WORLD_SETTINGS, "gamerule immediate_respawn false", "scoreboard objectives remove deaths"):
                        rcon.command(command)


def run_task(scene: Scene, task: Task, contestant: Contestant, seconds: float | None = None, context: dict | None = None, run_id: str | None = None, clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep) -> dict:
    """Builds the scene, puts the player on its start with nothing, starts the contestant, scores until the task is done, the time is up or the
    contestant ends, and puts the arena back. Raises RunFailed when an agent leaves no score and StartNotClean when the clear did not take."""
    seconds = task.seconds if seconds is None else seconds
    player = contestant.player
    run_id = run_id or run.make_run_id(scene, f"{task.name}-{contestant.label}")
    run_dir = run.RUNS_DIR / run_id
    context = {"label": contestant.label, "scenario": run.scene_id(scene), "family": scene.family, "seed": scene.seed, "scene_digest": scene.digest, "task": task.name, **(context or {})}
    pauses = None
    with run.arena_lock(), run.Rcon() as rcon, contestant.admitted(rcon, task, clock, sleep):
        run_dir.mkdir(parents=True)
        run.save_world(rcon, region=REGION, shell=True)
        rcon.command("scoreboard objectives add deaths deathCount")
        rcon.command("gamerule immediate_respawn true")  # the bridge cannot click Respawn, and a human gets the same rule
        try:
            if player != run.PLAYER:
                rcon.command(f"tp {run.PLAYER} {run.PARK_POSE}")  # the agent's player is not left standing where the scene is built around a human
            prepare_player(rcon, player)
            run.build_scene(rcon, scene, player)
            run.set_respawn(rcon, scene.start, player)
            sleep(SETTLE_S)
            pauses = pause.Pauses(contestant.pause_events(run_dir), lambda frozen: run.mark_frozen(run.CHANGES, frozen), clock)
            contestant.start(task, seconds, run_dir, context)
            watched = watch(rcon, task, player, seconds, contestant.ended, pauses, sleep)
            with run.Rcon() as scoring:  # not the polling connection, which Ctrl-C may have cut mid-reply
                deaths = run.death_count(scoring, player)
        finally:
            put_back(contestant, pauses)
    result = {
        "task": task.name,
        "objective": task.objective,
        "scenario": run.scene_id(scene),
        "family": scene.family,
        "seed": scene.seed,
        "scene_digest": scene.digest,
        "set": run.SET.name,
        "label": contestant.label,
        "player": player,
        "run_id": run_id,
        "run_dir": str(run_dir),
        "seconds": seconds,
        "run_s": round(watched.run_s, 1),
        "paused_s": round(pauses.paused_s(), 1),
        "unresumed_wait": pauses.unresumed(),
        "end": watched.end,
        "done": task.goal.name in watched.seen,
        "time_to_done_s": watched.seen.get(task.goal.name),
        "milestones": watched.seen,
        "deaths": deaths,
        "region": list(REGION),
        "left_region": watched.left_region_s is not None,
        "left_region_s": watched.left_region_s,
        **contestant.report(run_dir),
    }
    result["status"] = run.result_status(result)
    (run_dir / "result.json").write_text(json.dumps(result))
    run.index_run(run_dir)
    return result


def run_cli(scene: Scene, args: argparse.Namespace) -> dict:
    """The `early_game:<seed>` command line of `run.main`."""
    if args.task not in TASKS:
        raise SystemExit(f"{scene.family} needs --task {'|'.join(TASKS)}")
    if args.objective:
        raise SystemExit("--objective does not apply: the task gives the objective")
    if args.human and (args.agent_cmd != shlex.join(run.DEFAULT_AGENT_CMD) or args.agent_args or args.label or args.agent != "controller"):
        raise SystemExit("--human runs no agent: leave --agent, --agent-cmd, --agent-args and --label out")
    if args.agent == "programming" and args.agent_cmd != shlex.join(run.DEFAULT_AGENT_CMD):
        raise SystemExit("--agent programming runs sandbox/src/cli.ts agent: leave --agent-cmd out")
    task = TASKS[args.task]
    if args.agent == "programming":
        contestant: Contestant = programming_agent.ProgrammingAgent(args.label or programming_agent.LABEL, tuple(shlex.split(args.agent_args)))
    elif args.human:
        try:
            contestant = Human(args.human)
        except ValueError as error:
            raise SystemExit(str(error)) from error
    else:
        command = tuple(shlex.split(args.agent_cmd))
        contestant = Agent(run.agent_label(list(command), args.label), command, tuple(shlex.split(args.agent_args)))
    return run_task(scene, task, contestant, args.seconds)
