"""`run.json`: the evaluator's record of one early-game attempt in a stable, versioned shape, so that runs of one task can be compared across
versions of the agent. It is the authority: `early_game.run_task` writes it, and writes `result.json`, the flat row older readers take, as
`result(record)` of it. An attempt that fails without a score still leaves a record (`Failed`), so a version's failures count.
Its sections follow Harbor's trial result (`task`, `agent`, `verifier` and its rewards, timing, usage, files); `harbor_export.py` maps
them. docs/LOGS.md, "The run record", explains the sections.

    python -m liveeval history                        (every task with run records, and how many runs each has)
    python -m liveeval history early_game-3/pickaxe   (that task's runs by task version, agent version and trial description: attempts, valid and completed runs, and times)

A change that a v1 reader could misread bumps `SCHEMA_VERSION`; `load` refuses a version it does not know. The trial description
(`description`) was added to v1 as a new field: a v1 reader that does not know it reads the rest as before, and a record without it
compares with no other.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import socket
import statistics
from collections.abc import Iterable
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, NotRequired, TypedDict, cast

from liveeval import client_frames, client_options, code_metrics, run

SCHEMA_VERSION: Literal[1] = 1
FILE = "run.json"
RESULT = "result.json"  # `result(record)`, written beside a scored record
DESCRIPTION = "description.json"  # the trial description, written before the attempt; the record copies it
AGENT_FILES = {  # pointer name: path below the agent's run directory (docs/LOGS.md, "Programming agent runs")
    "agent_manifest": "records/manifest.json",
    "trace": "control/trace.jsonl",
    "conversation": "records/conversation.txt",
    "session": "records/session.sqlite",
    "bash": "records/bash",
    "blobs": "records/blobs",
    "papercuts": "records/papercut.jsonl",
    "rate_limits": "records/rate-limits.jsonl",
    "workspace": "records/workspace",
}
CLIENT_FRAMES = f"{client_frames.DIR}/index.jsonl"


class Task(TypedDict):
    id: str  # "<scenario>/<name>", as early_game-3/pickaxe
    name: str
    scenario: str
    family: str
    seed: int
    scene_digest: str
    objective: str
    cap_s: float
    version: str  # `task_version` of the scene digest, objective and cap: runs of one version played the same task
    drawn: NotRequired[dict]  # a bench run's draw: what its seed chose (bench_tasks.py)


class Agent(TypedDict):
    name: str  # "programming", or "human"
    label: str
    version: str | None  # `agent_version` of the code that ran; None for a human, or when the manifest cannot name it
    commit: str | None
    dirty: bool | None  # tracked files differ from the commit
    diff_sha256: str | None
    untracked_sha256: str | None
    models: dict[str, str]  # alias: "route/model"
    switches: dict[str, bool | float | None]
    source_frame_size: dict[str, int] | None
    cmd: list[str]
    args: list[str]
    run_dir: str | None  # the agent's own run directory


class Trial(TypedDict):
    run_id: str
    set: str
    host: str
    player: str
    run_dir: str
    started_at: str  # UTC, when the run directory was made
    ended_at: str  # UTC, when the record was written


class ReachScore(TypedDict):
    """A reach run's distances to the gold (None before the first sample), the last time it got nearer, its falls and its stall bound (`reach.py`)."""

    start_distance: float | None
    min_distance: float | None
    final_distance: float | None
    last_progress_s: float
    falls: int
    stall_s: float


class Verifier(TypedDict):
    rewards: dict[str, float]  # {"done": 1.0 or 0.0}, as Harbor's verifier result
    end: str  # done, time, contestant-ended, stopped, and for the reach task stalled, or killed when the evaluator killed the agent
    done: bool
    time_to_done_s: float | None
    run_s: float
    milestones: dict[str, float]
    deaths: int
    region: NotRequired[list[int]]  # the arena tasks' runs only, as the two below
    left_region: NotRequired[bool]
    left_region_s: NotRequired[float | None]
    reach: NotRequired[ReachScore]  # the reach task's runs only
    bench: NotRequired[dict]  # a bench task's own fields (bench_scoring.py), with `max_distance_from_start`


class Intervention(TypedDict):
    """A user message or a kill the evaluator plans to send the agent at `at_s` seconds of play (`early_game.Message`, `early_game.Kill`)."""

    kind: str  # "message" or "kill"
    at_s: float
    text: NotRequired[str]  # a message's


class Reconcile(TypedDict):
    exit_code: int
    settled: dict | None  # what `reconcile` printed (sandbox/README.md, "Stop and reconcile"); None when it printed no JSON


class Sent(Intervention):
    sent_s: float  # when it went, in seconds of play, as fine as the poll
    delivered: NotRequired[bool]  # a message's: false when the agent had already exited
    signal: NotRequired[str]  # a kill's: SIGKILL, to the agent's process group
    reconcile: NotRequired[Reconcile]  # a kill's, run right after it


class Validity(TypedDict):
    status: str  # "ok", or "rate-limited" or "options-changed": not a valid score (docs/LIVE_TESTS.md, "Rate limits", "Client options")
    client_options_changed: list[str]  # the guarded client settings that differ from the template or from before the run
    paused_s: float
    unresumed_wait: bool
    rate_limited_calls: int
    agent_outcome: str | None


class Tokens(TypedDict):
    input: int
    output: int
    cache_read: int
    cache_write: int


class Usage(TypedDict):
    cost_usd: float | None
    tokens: Tokens
    mind_turns: int
    model_calls: dict[str, int]
    inputs_applied: int
    inputs_refused: int
    papercuts: int
    bash_commands: NotRequired[int]
    executions: NotRequired[int]  # connections agent code opened to the broker
    idle_s: NotRequired[float]  # the agent's own count of the time with no turn and no bash command running, from its outcome
    last_turn_s: NotRequired[float | None]  # when the main conversation's last reply came, in seconds from the agent's start; None with no reply


class Recordings(TypedDict):
    server: dict | None  # `server_telemetry` summary of server.jsonl
    client_frames: dict | None  # `client_frames.Recording.summary`


class Frame(TypedDict):
    width: int
    height: int


class Server(TypedDict):
    """What the set's server ran, read host-side before the attempt. None where the server did not say."""

    paper: str | None  # the server's own version, as `/lamo run status` reports it
    telemetry_plugin: str | None  # the plugin's release
    telemetry_plugin_sha256: str | None  # of the jar the server loaded it from


class Client(TypedDict):
    """The client the contestant played through, read before the attempt. None where it did not say, and for a human's own client."""

    machine: str | None  # the host it renders on: the set's MC_CLIENT_SSH host, else the evaluator's
    minecraft: str | None
    mod: str | None  # the mod's release
    mod_sha256: str | None  # of the jar the client loaded it from
    renderer: str | None
    frame: Frame | None  # the source frame size, as the agent's frames come
    fov: int | None


class AgentSettings(TypedDict):
    """What the agent ran with, from its manifest, which the runtime writes before the agent acts. None where the manifest does not say."""

    image_id: str | None  # podman's id of the sandbox image: the digest of its config
    models: dict[str, str] | None
    main_model: str | None
    tools: dict | None  # {"available": [...], "disabled": [...]}
    resources: dict | None  # the manifest's limits: spend, model calls in flight, log size, time cap
    pause: dict | None  # the rate-limit pause policy
    switches: dict | None
    knowledge: dict | None  # {"seedSha256": ...}: the sha256 of what /work/skills and /work/wiki started with, null when empty
    args: list[str]


class Template(TypedDict):
    name: str
    seed: int
    sha256: str  # of the template's world folder (`worlds.tree_sha256`)


class Restoration(TypedDict):
    method: str  # "region-clone": `region` is cloned back from its backup; "world-template": the task world is copied from `template`. Then the player is cleared and `world_settings` run
    region: NotRequired[list[int]]
    template: NotRequired[Template]
    world_settings: list[str]


class Description(TypedDict):
    """The trial description: what an attempt was played under, fixed before it started. Two runs compare only when their descriptions are
    equal and nothing in them is unknown (`comparison`)."""

    set: str
    server: Server
    client: Client
    agent: AgentSettings | None  # None for a human: no agent ran
    verifier: str  # `early_game.VERIFIER`, or a reach task's `ReachTask.verifier`
    restoration: Restoration
    interventions: NotRequired[list[Intervention]]  # only when some are planned, so a run without any compares with runs from before the field
    agent_manifest: ManifestRead | None  # which manifest `agent` was read from; None for a human and before it was read. Not compared.


class ManifestRead(TypedDict):
    path: str  # relative to the evaluator's run directory
    sha256: str  # of the bytes `agent` was read from; the runtime rewrites the manifest when the run ends


class Described(TypedDict):
    """`description.json`: the task and the description, written before the contestant starts and again once the agent's manifest is read."""

    task: Task
    description: Description


UNKNOWN_SERVER = Server(paper=None, telemetry_plugin=None, telemetry_plugin_sha256=None)
UNKNOWN_CLIENT = Client(machine=None, minecraft=None, mod=None, mod_sha256=None, renderer=None, frame=None, fov=None)


class Failure(TypedDict):
    type: str  # the exception's class, as RunFailed
    message: str


class Common(TypedDict):
    schema_version: Literal[1]
    backfilled: bool  # true in a record the retired `backfill-run-records` command wrote later from an older run's result.json
    task: Task
    agent: Agent
    trial: Trial
    files: dict[str, str]  # pointer name: path relative to the run directory, for each that exists
    evaluator_files: list[str]  # what else the evaluator's run directory holds
    description: NotRequired[Description]  # absent in records written before it, and in backfilled ones


class Scored(Common):
    outcome: Literal["scored"]
    verifier: Verifier
    validity: Validity
    usage: Usage | None  # None for a human
    recordings: Recordings
    interventions: NotRequired[list[Sent]]  # those sent, when some were planned
    code: NotRequired[code_metrics.CodeMetrics]  # what the agent's code did (docs/LIVE_TESTS.md, "Code metrics"); absent for a human and for older runs


class Failed(Common):
    outcome: Literal["failed"]
    failure: Failure


RunRecord = Scored | Failed


def utc(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def utc_now() -> str:
    return utc(datetime.now(UTC))


def canonical(value: object) -> object:
    """`value` with every number a float, so 300 and 300.0 are one value; `digest` sorts map keys."""
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return value
    if isinstance(value, int | float):
        return float(value)
    if isinstance(value, dict):
        return {key: canonical(item) for key, item in value.items()}
    return [canonical(item) for item in cast(Iterable, value)]


def digest(value: object) -> str:
    return hashlib.sha256(json.dumps(canonical(value), sort_keys=True).encode()).hexdigest()[:12]


def task_version(scene_digest: str, objective: str, cap_s: float) -> str:
    return digest([scene_digest, objective, cap_s])


def agent_version(code: dict) -> str | None:
    """The commit's first 12 digits, then `-dirty-` and the first 8 of the tracked diff's sha256, then `-untracked-` and the first 8 of the
    untracked files' sha256, each when there is one. None without a commit, and for a dirty manifest from before untracked files were hashed
    (no `untrackedSha256`), whose code is not known."""
    if code.get("commit") is None or (code["dirty"] and "untrackedSha256" not in code):
        return None
    diff, untracked = code.get("diffSha256"), code.get("untrackedSha256")
    return code["commit"][:12] + (f"-dirty-{diff[:8]}" if diff else "") + (f"-untracked-{untracked[:8]}" if untracked else "")


def manifest_of(agent_dir: Path | None) -> dict:
    """The agent's manifest, or {} when it got no run directory or wrote none."""
    manifest_file = agent_dir / AGENT_FILES["agent_manifest"] if agent_dir else None
    return json.loads(manifest_file.read_text()) if manifest_file and manifest_file.exists() else {}


def models_of(manifest: dict) -> dict[str, str]:
    return {alias: f"{model['route']}/{model['model']}" for alias, model in manifest.get("models", {}).items()}


def agent_record(name: str, label: str, cmd: list[str], args: list[str], source_frame_size: dict[str, int] | None, agent_dir: Path | None) -> Agent:
    """Who played: for an agent, the code, models and switches its manifest names, if it got as far as writing one."""
    manifest = manifest_of(agent_dir)
    code = manifest.get("code") or {"commit": None, "dirty": None}
    return Agent(
        name=name,
        label=label,
        version=agent_version(code),
        commit=code["commit"],
        dirty=code["dirty"],
        diff_sha256=code.get("diffSha256"),
        untracked_sha256=code.get("untrackedSha256"),
        models=models_of(manifest),
        switches=manifest.get("switches", {}),
        source_frame_size=source_frame_size,
        cmd=cmd,
        args=args,
        run_dir=str(agent_dir) if agent_dir else None,
    )


def agent_settings(manifest: dict, args: list[str]) -> AgentSettings:
    return AgentSettings(
        image_id=manifest.get("versions", {}).get("imageId"),
        models=models_of(manifest) if "models" in manifest else None,
        main_model=manifest.get("mainModel"),
        tools=manifest.get("tools"),
        resources=manifest.get("limits"),
        pause=manifest.get("pause"),
        switches=manifest.get("switches"),
        knowledge=manifest.get("knowledge"),
        args=args,
    )


def unknown(description: Description | None) -> list[str]:
    """The fields of the description that are not known, as `section.field`; `description` itself when the record has none.
    A human's `agent` is known: none ran. A null inside a field's value, as a switch that is off, is that value, not unknown."""
    if description is None:
        return ["description"]
    sections = {"server": description["server"], "client": description["client"], "agent": description["agent"] or {}}
    return [f"{name}.{field}" for name, section in sections.items() for field, value in section.items() if value is None]


def comparison(description: Description | None) -> str | None:
    """The digest that runs played under the same conditions share, or None when any of them is unknown: such a run compares with no other."""
    return None if unknown(description) else digest({name: value for name, value in description.items() if name != "agent_manifest"})


def task_record(scene: dict, name: str, objective: str, cap_s: float) -> Task:
    """`scene` has `scenario`, `family`, `seed` and `scene_digest`, as a result does."""
    return Task(
        id=f"{scene['scenario']}/{name}",
        name=name,
        scenario=scene["scenario"],
        family=scene["family"],
        seed=scene["seed"],
        scene_digest=scene["scene_digest"],
        objective=objective,
        cap_s=float(cap_s),
        version=task_version(scene["scene_digest"], objective, cap_s),
    )


def common(task: Task, agent: Agent, run_id: str, set_name: str, player: str, run_dir: Path, started_at: str, ended_at: str, beside: tuple[str, ...], description: Description | None) -> Common:
    """`beside` names the files written next to the record, which may not be there yet."""
    files = {"result": RESULT} if RESULT in beside else {}
    files |= {"client_frames": CLIENT_FRAMES} if (run_dir / CLIENT_FRAMES).exists() else {}
    if agent["run_dir"]:
        agent_dir = Path(agent["run_dir"])
        files |= {name: os.path.relpath(agent_dir / path, run_dir) for name, path in AGENT_FILES.items() if (agent_dir / path).exists()}
    record = Common(
        schema_version=SCHEMA_VERSION,
        backfilled=False,
        task=task,
        agent=agent,
        trial=Trial(run_id=run_id, set=set_name, host=socket.gethostname(), player=player, run_dir=str(run_dir), started_at=started_at, ended_at=ended_at),
        files=files,
        evaluator_files=sorted({entry.name for entry in run_dir.iterdir() if entry.name != FILE} | set(beside)),
    )
    return record if description is None else record | {"description": description}


def scored(result: dict, agent: Agent, started_at: str, ended_at: str, description: Description | None, task: Task | None = None) -> Scored:
    """The record of a scored run from its result fields: the score, and for an agent the counts `ProgrammingAgent.report` adds. `task` is a
    bench run's task section; an arena run's is made from the result."""
    run_dir = Path(result["run_dir"])
    task = task or task_record(result, result["task"], result["objective"], result["seconds"])
    record = common(task, agent, result["run_id"], result["set"], result["player"], run_dir, started_at, ended_at, (RESULT,), description)
    return Scored(
        **record,
        outcome="scored",
        verifier=Verifier(
            rewards={"done": 1.0 if result["done"] else 0.0, **result.get("rewards", {})},
            end=result["end"],
            done=result["done"],
            time_to_done_s=result["time_to_done_s"],
            run_s=result["run_s"],
            milestones=result["milestones"],
            deaths=result["deaths"],
            **{key: result[key] for key in ("region", "left_region", "left_region_s", "reach", "bench") if key in result},
        ),
        validity=Validity(
            status=run.result_status(result),
            client_options_changed=result.get("client_options_changed", []),
            paused_s=result["paused_s"],
            unresumed_wait=result["unresumed_wait"],
            rate_limited_calls=result.get("rate_limited_calls", 0),
            agent_outcome=result.get("agent_outcome"),
        ),
        usage=None
        if agent["name"] == "human"
        else Usage(
            cost_usd=result["cost_usd"],
            tokens=result["tokens"],
            mind_turns=result["mind_turns"],
            model_calls=result["model_calls"],
            inputs_applied=result["inputs_applied"],
            inputs_refused=result["inputs_refused"],
            papercuts=result["papercuts"],
            **{key: result[key] for key in ("bash_commands", "executions", "idle_s", "last_turn_s") if key in result},
        ),
        recordings=Recordings(server=result.get("server"), client_frames=result.get("client_frames")),
        **{key: result[key] for key in ("interventions", "code") if key in result},
    )


def failed(task: Task, agent: Agent, run_id: str, player: str, run_dir: Path, started_at: str, description: Description, error: Exception) -> Failed:
    return Failed(**common(task, agent, run_id, run.SET.name, player, run_dir, started_at, utc_now(), (), description), outcome="failed", failure=Failure(type=type(error).__name__, message=str(error)))


def result(record: Scored) -> dict:
    """The flat row of `result.json` (docs/LIVE_TESTS.md, "Early-game tasks"), as readers before the run record take it."""
    task, agent, trial, verifier, validity = record["task"], record["agent"], record["trial"], record["verifier"], record["validity"]
    row = {
        "task": task["name"],
        "objective": task["objective"],
        "scenario": task["scenario"],
        "family": task["family"],
        "seed": task["seed"],
        "scene_digest": task["scene_digest"],
        "set": trial["set"],
        "label": agent["label"],
        "player": trial["player"],
        "run_id": trial["run_id"],
        "run_dir": trial["run_dir"],
        "seconds": task["cap_s"],
        "run_s": verifier["run_s"],
        "paused_s": validity["paused_s"],
        "unresumed_wait": validity["unresumed_wait"],
        "client_options_changed": validity["client_options_changed"],
        **({"client_options_restore": client_options.RESTORE} if validity["client_options_changed"] else {}),
        **{key: verifier[key] for key in ("end", "done", "time_to_done_s", "milestones", "deaths", "region", "left_region", "left_region_s", "reach", "bench") if key in verifier},
        **({"interventions": record["interventions"]} if "interventions" in record else {}),
        "server": record["recordings"]["server"],
    }
    if record["usage"] is None:
        return row | {"mode": "human", "status": validity["status"]}
    return row | {
        "mode": "agent",
        "agent": agent["name"],
        "agent_cmd": agent["cmd"],
        "agent_args": agent["args"],
        "agent_run_dir": agent["run_dir"],
        "source_frame_size": agent["source_frame_size"],
        "client_frames": record["recordings"]["client_frames"],
        "agent_outcome": validity["agent_outcome"],
        "rate_limited_calls": validity["rate_limited_calls"],
        **record["usage"],
        **({"code": record["code"]} if "code" in record else {}),
        "status": validity["status"],
    }


def write(run_dir: Path, record: RunRecord) -> None:
    (run_dir / FILE).write_text(json.dumps(record, indent=2) + "\n")


def write_description(run_dir: Path, described: Described) -> None:
    """Whole, through a temporary file, so a reader never sees half of it."""
    temporary = run_dir / f"{DESCRIPTION}.tmp"
    temporary.write_text(json.dumps(described, indent=2) + "\n")
    temporary.replace(run_dir / DESCRIPTION)


def load(path: Path) -> RunRecord:
    record = json.loads(path.read_text())
    if record.get("schema_version") != SCHEMA_VERSION:
        raise ValueError(f"{path}: schema_version {record.get('schema_version')!r}, this reader knows {SCHEMA_VERSION}")
    return cast(RunRecord, record)


def records(runs_dir: Path) -> list[RunRecord]:
    """Every run record below `runs_dir`, oldest start first."""
    return sorted((load(path) for path in runs_dir.glob(f"*/{FILE}")), key=lambda record: record["trial"]["started_at"])


def shown(agent: Agent) -> str:
    frame = agent["source_frame_size"]
    switches = [name if value is True else f"{name}={value:g}" for name, value in sorted(agent["switches"].items()) if value not in (False, None)]
    parts = [f"{frame['width']}x{frame['height']}" if frame else "", *(f"{alias}={model}" for alias, model in sorted(agent["models"].items())), *switches, *agent["args"]]
    return " ".join(part for part in parts if part) or "-"


def trial_shown(description: Description | None) -> str:
    missing = unknown(description)
    if not missing:
        return cast(str, comparison(description))
    return "none" if description is None else "unknown: " + ",".join(path.rpartition(".")[2] for path in missing)


def history(task_id: str, runs: Iterable[RunRecord]) -> str:
    """A table of the task's attempts, one row per task version, agent version and trial description, in the order each first ran.
    `attempts` counts every record, `failed` those that left no score, `valid` the scored runs whose `validity.status` is ok, and `completed`
    the valid runs that reached the goal; the rate and times are over valid runs. A run whose agent version or trial description is not
    known, in whole or in part, is a row of its own: nothing says it played under the same conditions as another."""
    groups: dict[tuple[str, str, str], list[RunRecord]] = {}
    for record in runs:
        if record["task"]["id"] == task_id:
            known = record["agent"]["version"] or ("human" if record["agent"]["name"] == "human" else None)
            key = (record["task"]["version"], known or record["trial"]["run_id"], comparison(record.get("description")) or record["trial"]["run_id"])
            groups.setdefault(key, []).append(record)
    if not groups:
        return f"no run records of {task_id}"
    header = ("task", "cap_s", "agent", "trial", "settings", "attempts", "failed", "valid", "completed", "rate", "median_completed_s", "best_s", "first", "last")
    rows = [header]
    for group in groups.values():
        first = group[0]
        valid = [record["verifier"] for record in group if record["outcome"] == "scored" and record["validity"]["status"] == "ok"]
        times = [time for verifier in valid if (time := verifier["time_to_done_s"]) is not None]
        rows.append((
            first["task"]["version"],
            f"{first['task']['cap_s']:g}",
            first["agent"]["version"] or ("human" if first["agent"]["name"] == "human" else "unknown"),
            trial_shown(first.get("description")),
            shown(first["agent"]),
            str(len(group)),
            str(sum(record["outcome"] == "failed" for record in group)),
            str(len(valid)),
            str(len(times)),
            f"{len(times) / len(valid):.0%}" if valid else "-",
            f"{statistics.median(times):g}" if times else "-",
            f"{min(times):g}" if times else "-",
            first["trial"]["started_at"][:16].replace("T", " "),
            group[-1]["trial"]["started_at"][:16].replace("T", " "),
        ))
    widths = [max(len(row[column]) for row in rows) for column in range(len(header))]
    return "\n".join("  ".join(cell.ljust(width) for cell, width in zip(row, widths)).rstrip() for row in rows)


def tasks(runs: Iterable[RunRecord]) -> str:
    counts: dict[str, int] = {}
    for record in runs:
        counts[record["task"]["id"]] = counts.get(record["task"]["id"], 0) + 1
    return "\n".join(f"{task}  {count}" for task, count in sorted(counts.items())) or "no run records"


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m liveeval history")
    parser.add_argument("task", nargs="?", help="a task id, as early_game-3/pickaxe; without it, every task with run records")
    parser.add_argument("--runs", type=Path, default=run.RUNS_DIR, help=f"the runs directory (default {run.RUNS_DIR})")
    args = parser.parse_args(argv)
    runs = records(args.runs)
    print(history(args.task, runs) if args.task else tasks(runs))
