"""Bench tasks (#144): a task world from a template, set up, played by the programming agent or a human, scored, and taken down.

    python -m liveeval bench tasks                                   (the tasks, their caps and objectives)
    python -m liveeval bench template T3 [--seed S] [--as NAME]      (draw seeds until one meets T3's criteria, and save its world as the template)
    python -m liveeval bench T3:<run seed> [--template NAME] [--human human_a] [--seconds N] [--label NAME] [--agent-args "..."]
    python -m liveeval bench restore                                 (take down a task world a dead run left up)
    python -m liveeval bench report RUN_DIR...                       (success rate, censored time and peak rate per task)

A run takes the set's arena lock, puts the task world back from its template (`worlds.reset`, which refuses a template that changed), sets
the world's rules, runs the draw's setup round the start, brings in the draw's test bots, puts the player on the start with nothing but the
task's kit, and starts the contestant with the objective. Its verifier (`bench_scoring.py`) is polled as the early-game tasks are
(`early_game.watch`); the run ends when it is done, at the cap, or when the contestant ends. Then the player goes back to the main world, the
bots leave and the task world is unloaded without saving. `run.json` describes the trial: the task with its draw, the run seed, and the
template's name, seed and hash in `description.restoration`. docs/LIVE_TESTS.md, "Bench tasks", has the procedure.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import math
import random
import re
import shlex
import statistics
import subprocess
import sys
import time
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import NamedTuple, Protocol, cast

import site_env

from liveeval import client_options, code_metrics, early_game, interventions, pause, programming_agent, run, run_record, server_telemetry, worlds
from liveeval.bench_scoring import Verifier
from liveeval.bench_tasks import TASKS, BenchTask, Bot, Draw, Place
from liveeval.early_game import Contestant, Human
from liveeval.run import WORLD_SETTINGS
from liveeval.scene import Pose

WORLD_RECORD = run.LOG_DIR / "bench_world.json"  # a run's task world is up; the next run or `bench restore` takes it down
VERIFIER_REVISION = 1  # bump when how bench verifiers poll changes; a task's own changes bump its `revision`
SETTLE_S = 2.0
BOT_JOIN_S = 60.0
BOT_STOP_S = 10.0
BOTS_DIR = run.ROOT / "testbots"
OVERWORLD_SPAWN = f"execute in {run.OVERWORLD} run tp {{player}} {run.SPAWN_POSE}"


class Briefing(NamedTuple):
    """What a contestant is told: as `tasks.Task` is for the early-game tasks."""

    name: str
    objective: str


def verifier_id(task: BenchTask) -> str:
    return f"bench-{task.name}-{run_record.digest([VERIFIER_REVISION, task.name, task.revision])}"


def task_section(task: BenchTask, draw: Draw, run_seed: int, template: worlds.Template, cap_s: float) -> run_record.Task:
    """The run record's task: one version per task revision, template and cap, whatever the run seed drew."""
    return run_record.Task(
        id=f"bench/{task.name}",
        name=task.name,
        scenario=f"bench/{template.name}",
        family="bench",
        seed=run_seed,
        scene_digest=template.sha256[:12],
        objective=draw.objective,
        cap_s=float(cap_s),
        version=run_record.digest([template.sha256, task.name, task.revision, cap_s]),
        drawn=draw.drawn,
    )


def restoration(template: worlds.Template) -> run_record.Restoration:
    return run_record.Restoration(method="world-template", template=run_record.Template(name=template.name, seed=template.seed, sha256=template.sha256), world_settings=list(WORLD_SETTINGS))


@dataclass
class Travelled:
    """The verifier, and how far the player got from the start (horizontally), for runs that wander (bench design, section 2)."""

    verifier: Verifier
    start: tuple[float, float]
    farthest: float = 0.0

    @property
    def poll_s(self) -> float:
        return self.verifier.poll_s

    def poll(self, rcon, player: str, at: float, position: tuple[float, float, float]) -> None:
        self.farthest = max(self.farthest, math.dist(self.start, (position[0], position[2])))
        self.verifier.poll(rcon, player, at, position)

    def end(self, at: float) -> str | None:
        return self.verifier.end(at)

    def fields(self) -> dict:
        own = self.verifier.fields()
        return {"milestones": {}, **own, "bench": {**own["bench"], "max_distance_from_start": round(self.farthest, 1)}}


@dataclass
class OneLife:
    """The verifier, with the run over at the player's first death: for a task whose kit or setup a respawn does not give back."""

    verifier: Verifier
    died: bool = False

    @property
    def poll_s(self) -> float:
        return self.verifier.poll_s

    def poll(self, rcon, player: str, at: float, position: tuple[float, float, float]) -> None:
        self.died = run.death_count(rcon, player) > 0
        if not self.died:
            self.verifier.poll(rcon, player, at, position)

    def end(self, at: float) -> str | None:
        return "died" if self.died else self.verifier.end(at)

    def fields(self) -> dict:
        return self.verifier.fields()


class TestBot(Protocol):
    name: str

    def go(self) -> None: ...

    def stop(self) -> None: ...


@dataclass
class BotProcess:
    """A bench bot (testbots/src/bench-bot.ts) the evaluator runs for a run."""

    name: str
    process: subprocess.Popen

    @classmethod
    def start(cls, bot: Bot, run_dir: Path) -> BotProcess:
        host, port = site_env.server_address()
        script = json.dumps({"lines": [{"at_s": line.at_s, "text": line.text} for line in bot.lines]})
        flags = ["--name", bot.name, "--host", host, "--port", str(port), "--logs", str(run_dir / "bots"), "--script", script]
        with (run_dir / f"{bot.name}.log").open("w") as output:
            process = subprocess.Popen(["bun", "run", "src/bench-bot.ts", *flags], stdin=subprocess.PIPE, stdout=output, stderr=subprocess.STDOUT, cwd=BOTS_DIR, text=True)
        return cls(bot.name, process)

    def go(self) -> None:
        self.process.stdin.write("go\n")
        self.process.stdin.flush()

    def stop(self) -> None:
        with contextlib.suppress(BrokenPipeError, OSError):
            self.process.stdin.close()
        try:
            self.process.wait(BOT_STOP_S)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()


StartBot = Callable[[Bot, Path], TestBot]


def placed(start: tuple[int, int], place: Place) -> str:
    return worlds.at(start[0] + place.dx, start[1] + place.dz, place.command)


def set_up(rcon, task: BenchTask, draw: Draw, start: tuple[int, int]) -> None:
    """The world's rules for the run and the draw's setup, each placed command run once its chunk is loaded."""
    for command in task.rules.commands(worlds.KEY):
        rcon.command(command)
    for step in draw.setup:
        if isinstance(step, Place):
            worlds.forceload(rcon, start[0] + step.dx, start[1] + step.dz, 0)
            rcon.command(placed(start, step))
        else:
            rcon.command(step)


@dataclass
class Cleanup:
    failures: list[Exception] = field(default_factory=list)

    def attempt(self, name: str, action: Callable[[], object]) -> None:
        try:
            action()
        except Exception as error:
            self.failures.append(RuntimeError(f"{name}: {error}"))

    def finish(self) -> None:
        if self.failures:
            raise ExceptionGroup("Partial bench cleanup: " + "; ".join(str(error) for error in self.failures), self.failures)
        WORLD_RECORD.unlink(missing_ok=True)


def take_down(rcon, forget: bool = True) -> None:
    """Attempts unfreeze, evacuation and unload independently. Keeps the recovery record if any step fails."""
    cleanup = Cleanup()
    if WORLD_RECORD.exists() and json.loads(WORLD_RECORD.read_text()).get("frozen"):
        cleanup.attempt("unfreeze", lambda: rcon.command(pause.UNFREEZE))
    cleanup.attempt("evacuate", lambda: rcon.command(f"execute in {worlds.KEY} positioned 0 0 0 as @a[distance=0..] in {run.OVERWORLD} run tp @s {run.SPAWN_POSE}"))
    cleanup.attempt("unload", lambda: worlds.unload(rcon))
    if forget or cleanup.failures:
        cleanup.finish()


@contextlib.contextmanager
def whitelisted(rcon, names: list[str]) -> Iterator[None]:
    """The bots are on the whitelist for the run, and taken off it after only if the run put them on."""
    added = [name for name in names if name not in early_game.whitelisted(rcon.command("whitelist list"))]
    for name in added:
        rcon.command(f"whitelist add {name}")
    try:
        yield
    finally:
        if added:
            with run.Rcon() as fresh:
                for name in added:
                    fresh.command(f"whitelist remove {name}")


def bring_in(rcon, draw: Draw, start: tuple[int, int], run_dir: Path, start_bot: StartBot, clock: Callable[[], float], sleep: Callable[[float], None], bots: list[TestBot]) -> None:
    """Starts each bot, waits for it on the server, clears what it carries and puts it on its place. `bots` gets each as it starts, so a
    failure later still stops it."""
    for bot in draw.bots:
        bots.append(start_bot(bot, run_dir))
        waited = clock()
        while not early_game.is_online(rcon, bot.name):
            if clock() - waited >= BOT_JOIN_S:
                raise run.PlayerOffline(f"{bot.name} did not join within {BOT_JOIN_S:g} s (its log: {run_dir / f'{bot.name}.log'})")
            sleep(1.0)
        rcon.command(f"clear {bot.name}")
        worlds.forceload(rcon, start[0] + bot.dx, start[1] + bot.dz, 0)
        rcon.command(placed(start, Place(bot.dx, bot.dz, f"tp {bot.name} ~ ~ ~")))


def put_player(rcon, task: BenchTask, start: tuple[int, int], player: str) -> None:
    """On the start, facing south, respawning there, carrying the task's kit."""
    worlds.forceload(rcon, *start, 0)
    rcon.command(worlds.at(*start, f"tp {player} ~0.5 ~ ~0.5 0 0"))
    x, y, z = run.read_position(rcon, player)
    run.set_respawn(rcon, Pose(x, y, z, 0, 0), player, dimension=worlds.KEY)
    for item in task.rules.kit:
        rcon.command(f"give {player} {item}")


def telemetry_events(run_dir: Path) -> Callable[[], list[dict]]:
    """The run's server events so far; none before the recording starts."""

    def events() -> list[dict]:
        try:
            return server_telemetry.parse_events(server_telemetry.fetch_events(server_telemetry.run_id_for(run_dir)))
        except server_telemetry.Unavailable:
            return []

    return events


def put_back(rcon_factory: Callable[[], contextlib.AbstractContextManager], contestant: Contestant, bots: list[TestBot], pauses: pause.Pauses | None, verifier: Verifier) -> None:
    """Attempts every cleanup step, reports all failures and forgets recovery state only after full restoration."""
    cleanup = Cleanup()
    cleanup.attempt("contestant stop", contestant.stop)
    for bot in bots:
        cleanup.attempt(f"bot {bot.name} stop", bot.stop)
    try:
        with rcon_factory() as rcon:
            if pauses is not None:
                cleanup.attempt("pause end", lambda: pauses.end(rcon))
            for player in dict.fromkeys((contestant.player, run.PLAYER)):
                cleanup.attempt(f"return {player}", lambda: rcon.command(OVERWORLD_SPAWN.format(player=player)))
            cleanup.attempt("clear contestant", lambda: rcon.command(f"clear {contestant.player}"))
            cleanup.attempt("restore respawn", lambda: run.restore_respawn(rcon, contestant.player, forget_if_offline=contestant.player != run.PLAYER))
            cleanup.attempt("verifier clear", lambda: verifier.clear(rcon))
            for command in (*WORLD_SETTINGS, "scoreboard objectives remove deaths"):
                cleanup.attempt(command, lambda: rcon.command(command))
            for bot in bots:
                cleanup.attempt(f"kick {bot.name}", lambda: rcon.command(f"kick {bot.name}"))
            cleanup.attempt("task world", lambda: take_down(rcon, forget=False))
    except Exception as error:
        cleanup.failures.append(RuntimeError(f"cleanup connection: {error}"))
    cleanup.finish()


def run_bench(task: BenchTask, run_seed: int, contestant: Contestant, template: worlds.Template, seconds: float | None = None, run_id: str | None = None, clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep, start_bot: StartBot = BotProcess.start, templates: Path | None = None, server: Path | None = None) -> dict:
    """Plays one run of `task` with the draw of `run_seed` on `template`, and writes its run record and result row (as `early_game.run_task`)."""
    seconds = task.cap_s if seconds is None else seconds
    templates, server = templates or worlds.templates_dir(), server or worlds.server_dir()
    player = contestant.player
    draw = task.drawn(run_seed)
    briefing = Briefing(task.name, draw.objective)
    run_id = run_id or re.sub(r"[^A-Za-z0-9._-]", "-", f"{run.run_stamp()}-bench-{task.name}-{run_seed}-{contestant.label}")
    run_dir = run.RUNS_DIR / run_id
    verifier = draw.verifier(telemetry_events(run_dir))
    score = Travelled(OneLife(verifier) if task.rules.one_life else verifier, (template.start[0] + 0.5, template.start[1] + 0.5))
    score_id = verifier_id(task)
    attempted = task_section(task, draw, run_seed, template, seconds)
    bots: list[TestBot] = []
    pauses = None
    started_at = None
    server_facts, client_facts = run_record.UNKNOWN_SERVER, run_record.UNKNOWN_CLIENT
    options_file = client_options.options_path(run.SET.name)
    options_before = None

    def description() -> run_record.Description:
        return run_record.Description(set=run.SET.name, server=server_facts, client=client_facts, agent=contestant.settings(run_dir), verifier=score_id, restoration=restoration(template), agent_manifest=contestant.manifest())

    def write_description() -> None:
        run_record.write_description(run_dir, run_record.Described(task=attempted, description=description()))

    try:
        with run.arena_lock(), run.Rcon() as rcon, contestant.admitted(rcon, briefing, clock, sleep), whitelisted(rcon, [bot.name for bot in draw.bots]):
            run_dir.mkdir(parents=True)
            started_at = run_record.utc_now()
            server_facts, client_facts = early_game.server_versions(rcon), contestant.client()
            options_before = client_options.expected(run.SET.name)
            write_description()
            take_down(rcon)
            run.write_atomic(WORLD_RECORD, json.dumps({"world": worlds.WORLD, "run_dir": str(run_dir)}))
            worlds.reset(rcon, template, templates, server)
            rcon.command("scoreboard objectives add deaths deathCount")
            rcon.command("gamerule immediate_respawn false")
            try:
                if player != run.PLAYER:
                    rcon.command(f"tp {run.PLAYER} {run.PARK_POSE}")
                early_game.prepare_player(rcon, player)
                set_up(rcon, task, draw, template.start)
                verifier.prepare(rcon, player)
                bring_in(rcon, draw, template.start, run_dir, start_bot, clock, sleep, bots)
                put_player(rcon, task, template.start, player)
                worlds.release(rcon)
                sleep(SETTLE_S)
                pauses = pause.Pauses(contestant.pause_events(run_dir), lambda frozen: run.mark_frozen(WORLD_RECORD, frozen), clock)
                with early_game.server_recording(rcon, run_dir) as recording:
                    contestant.start(briefing, seconds, run_dir)
                    for bot in bots:
                        bot.go()
                    write_description()
                    watched = early_game.watch(rcon, score, player, seconds, contestant.ended, pauses, sleep, interventions.Interventions(None, ()), region=None)
                with run.Rcon() as counting:
                    deaths = run.death_count(counting, player)
                options_changed = client_options.changed(options_before, client_options.read(options_file))
                unresumed = pauses.unresumed()  # before the post-run turn, whose rate limits do not count against the run
                if watched.end not in early_game.UNFINISHED_ENDS:
                    contestant.finish()
            finally:
                put_back(run.Rcon, contestant, bots, pauses, verifier)
        fields = {
            "task": task.name,
            "objective": draw.objective,
            "scenario": attempted["scenario"],
            "family": "bench",
            "seed": run_seed,
            "scene_digest": attempted["scene_digest"],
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
            "server": recording,
            **contestant.report(run_dir),
        }
    except Exception as error:
        if started_at is not None:
            run_record.write(run_dir, run_record.failed(attempted, contestant.agent(run_dir), run_id, player, run_dir, started_at, description(), error))
        raise
    record = run_record.scored(fields, contestant.agent(run_dir), started_at, run_record.utc_now(), description(), task=attempted)
    run_record.write(run_dir, record)
    result = run_record.result(record)
    (run_dir / run_record.RESULT).write_text(json.dumps(result))
    return result


def rmst(times: list[float | None], cap_s: float) -> float:
    """Restricted mean time to done: a run that never got there counts at the cap."""
    return statistics.fmean(cap_s if done is None else min(done, cap_s) for done in times)


@dataclass
class Tally:
    cap_s: float
    attempts: list[run_record.RunRecord] = field(default_factory=list)
    runs: int = 0
    done: int = 0
    times: list[float | None] = field(default_factory=list)
    peak_rates: list[float] = field(default_factory=list)
    code: list[code_metrics.CodeMetrics] = field(default_factory=list)


def counts(records: list[run_record.RunRecord]) -> dict:
    scored = [record for record in records if record["outcome"] == "scored"]
    valid = [record for record in scored if record["validity"]["status"] == "ok"]
    failures: dict[str, int] = {}
    invalid: dict[str, int] = {}
    for record in records:
        if record["outcome"] == "failed":
            reason = record["failure"]["type"]
            failures[reason] = failures.get(reason, 0) + 1
        elif record["validity"]["status"] != "ok":
            reason = record["validity"]["status"]
            invalid[reason] = invalid.get(reason, 0) + 1
    return {
        "scheduled": None,
        "attempted": len(records),
        "scored": len(scored),
        "valid": len(valid),
        "completed": sum(record["verifier"]["done"] for record in valid),
        "excluded": len(records) - len(valid),
        "infrastructure_failures": dict(sorted(failures.items())),
        "invalid_scores": dict(sorted(invalid.items())),
        "game_failures": sum(not record["verifier"]["done"] for record in valid if "peak_rate" not in record["verifier"]["rewards"]),
    }


def summary(tally: Tally) -> dict:
    totals = {"counts": counts(tally.attempts), "runs": tally.runs}
    if not tally.runs:
        return totals
    if tally.peak_rates:
        return {**totals, "peak_rate_per_min": round(statistics.fmean(tally.peak_rates), 3), "log_peak_rate": round(statistics.fmean(math.log1p(rate) for rate in tally.peak_rates), 3)}
    restricted = rmst(tally.times, tally.cap_s)
    return {**totals, "success_rate": round(tally.done / tally.runs, 3), "rmst_s": round(restricted, 1), "time_score": round(1 - restricted / tally.cap_s, 3)}


TASK_OWN = ("verifier", "restoration")  # the parts of a bench run's trial description that follow its task: they split tasks, not conditions


MEAN_CODE_METRICS = ("executions", "distinct_programs", "reruns", "lines_left", "game_requests", "program_s", "turn_s", "idle_s")


def code_means(tallies: Iterable[Tally]) -> dict[str, float]:
    """The mean of each of `MEAN_CODE_METRICS` over the runs of a condition that have it; a metric no run has is left out."""
    runs = [metrics for tally in tallies for metrics in tally.code]
    known = {name: sorted(metrics[name] for metrics in runs if metrics[name] is not None) for name in MEAN_CODE_METRICS}
    return {name: round(statistics.fmean(values), 3) for name, values in known.items() if values}


def report(records: list[run_record.RunRecord]) -> dict:
    """Counts every supplied bench attempt, including failed and invalid ones, per condition and task version.
    Scores use valid runs only. Headlines require every bench task, including each supplied task version, to have a valid score.
    No schedule is recorded by this input format, so scheduled counts are unknown rather than inferred from attempts."""
    conditions: dict[tuple[str, str], dict[tuple[str, str], Tally]] = {}
    for record in records:
        if record["task"]["family"] != "bench":
            continue
        agent = record["agent"]["version"] or ("human" if record["agent"]["name"] == "human" else None)
        description = record.get("description")
        trial = description and run_record.comparison(cast(run_record.Description, {name: value for name, value in description.items() if name not in TASK_OWN}))
        key = (agent or f"unknown {record['trial']['run_id']}", trial or f"unknown {record['trial']['run_id']}")
        task = record["task"]
        version = run_record.digest([task["version"], *((description or {}).get(name) for name in TASK_OWN)])
        tally = conditions.setdefault(key, {}).setdefault((task["name"], version), Tally(cap_s=task["cap_s"]))
        tally.attempts.append(record)
        if record["outcome"] != "scored" or record["validity"]["status"] != "ok":
            continue
        verifier = record["verifier"]
        tally.runs += 1
        tally.done += verifier["done"]
        tally.times.append(verifier["time_to_done_s"])
        if "peak_rate" in verifier["rewards"]:
            tally.peak_rates.append(verifier["rewards"]["peak_rate"])
        if "code" in record:
            tally.code.append(record["code"])
    shown = []
    for (agent, trial), tallies in sorted(conditions.items()):
        names = [name for name, _ in tallies]
        tasks = {(name if names.count(name) == 1 else f"{name}@{version[:8]}"): summary(tally) for (name, version), tally in sorted(tallies.items())}
        goals = [task for task in tasks.values() if "success_rate" in task]
        missing = sorted(set(TASKS) - set(names))
        unscored = sorted(name for name, task in tasks.items() if not task["runs"])
        complete = not missing and not unscored and not trial.startswith("unknown ") and not agent.startswith("unknown ")
        shown.append({
            "agent": agent,
            "trial": trial,
            "tasks": tasks,
            "counts": counts([record for tally in tallies.values() for record in tally.attempts]),
            "headline": "complete" if complete else "incomplete",
            "missing_tasks": missing,
            "unscored_tasks": unscored,
            "bench_score": round(statistics.fmean(task["success_rate"] for task in goals), 3) if complete and goals else None,
            "time_score": round(statistics.fmean(task["time_score"] for task in goals), 3) if complete and goals else None,
            **({"code": means} if (means := code_means(tallies.values())) else {}),
        })
    return {"conditions": shown}


def random_seeds(rng: random.Random) -> Iterator[int]:
    while True:
        yield rng.randrange(-(2**63), 2**63)


def parse_run(text: str) -> tuple[BenchTask, int]:
    name, _, seed = text.partition(":")
    if name not in TASKS:
        raise SystemExit(f"{text}: the bench tasks are {', '.join(TASKS)} (python -m liveeval bench tasks)")
    return TASKS[name], int(seed or 0)


def main(argv: list[str]) -> None:
    if argv[:1] == ["tasks"]:
        for task in TASKS.values():
            print(f"{task.name:4} {task.cap_s:4d} s  {task.drawn(0).objective}")
        return
    if argv[:1] == ["restore"]:
        with run.arena_lock(), run.Rcon() as rcon:
            take_down(rcon)
        return
    if argv[:1] == ["report"]:
        print(json.dumps(report([run_record.load(Path(path) / run_record.FILE) for path in argv[1:]]), indent=2))
        return
    if argv[:1] == ["template"]:
        parser = argparse.ArgumentParser(prog="python -m liveeval bench template")
        parser.add_argument("task", choices=list(TASKS))
        parser.add_argument("--seed", type=int, help="try only this world seed (default: random seeds until one meets the criteria)")
        parser.add_argument("--as", dest="name", help="the template's name (default the task's; another name keeps a held-out seed)")
        parser.add_argument("--tries", type=int, default=24, help="starts tried round each seed's spawn (default 24)")
        parser.add_argument("--max-seeds", type=int, default=40, help="seeds drawn before giving up (default 40)")
        args = parser.parse_args(argv[1:])
        task = TASKS[args.task]
        seeds = [args.seed] if args.seed is not None else (seed for _, seed in zip(range(args.max_seeds), random_seeds(random.Random())))
        root = worlds.templates_dir()
        root.mkdir(parents=True, exist_ok=True)
        with run.arena_lock(), run.Rcon(timeout=300) as rcon:
            take_down(rcon)
            paper = early_game.server_versions(rcon)["paper"]
            template = worlds.build(rcon, args.name or task.name, task.name, task.criteria, seeds, root, worlds.server_dir(), paper, args.tries, lambda text: print(text, file=sys.stderr, flush=True))
        print(json.dumps(template.__dict__))
        return
    parser = argparse.ArgumentParser(prog="python -m liveeval bench")
    parser.add_argument("run", help="TASK:RUN_SEED, as T3:7")
    parser.add_argument("--template", help="the template to play on (default the task's own)")
    parser.add_argument("--seconds", type=float, help="the run's time limit (default the task's cap)")
    parser.add_argument("--label", help="names the agent in the run id and the result (default programming)")
    parser.add_argument("--human", metavar="PLAYER", help="a person plays as this test name (human_ and up to 10 lowercase letters or digits)")
    parser.add_argument("--agent-args", default="", help='extra agent flags, e.g. "--model ..."')
    args = parser.parse_args(argv)
    task, run_seed = parse_run(args.run)
    template = worlds.Template.load(args.template or task.name, worlds.templates_dir())
    if template.task != task.name:
        raise SystemExit(f"template {template.name} was made for {template.task}, not {task.name}")
    if args.human:
        if args.agent_args or args.label:
            raise SystemExit("--human runs no agent: leave --agent-args and --label out")
        try:
            contestant: Contestant = Human(args.human)
        except ValueError as error:
            raise SystemExit(str(error)) from error
    else:
        contestant = programming_agent.ProgrammingAgent(args.label or programming_agent.LABEL, tuple(shlex.split(args.agent_args)))
    print(json.dumps(run_bench(task, run_seed, contestant, template, args.seconds)))
