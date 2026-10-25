"""`run.json`: one record of a scored run in a stable, versioned shape, so that runs of one task can be compared across versions of the agent.

`early_game.run_task` writes it beside `result.json` in the evaluator's run directory, built from the result and the agent's own records.
`result.json` keeps its fields; `run.json` is the shape later tools read. Its sections follow Harbor's trial result (`task`, `agent`,
`verifier` and its rewards, timing, usage, files), so an export to Harbor would be a mapping. docs/LOGS.md, "The run record", explains the sections.

    python -m liveeval history                        (every task with run records, and how many runs each has)
    python -m liveeval history early_game-3/pickaxe   (that task's runs by task version and agent version: done rate and times)

A change that a v1 reader could misread bumps `SCHEMA_VERSION`; `load` refuses a version it does not know.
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
from typing import Literal, TypedDict, cast

from liveeval import client_frames, run
from liveeval.programming_agent import json_lines

SCHEMA_VERSION: Literal[1] = 1
FILE = "run.json"
AGENT_FILES = {  # pointer name: path below the agent's run directory (docs/LOGS.md, "Programming agent runs")
    "agent_manifest": "records/manifest.json",
    "trace": "control/trace.jsonl",
    "conversation": "records/conversation.txt",
    "session": "records/session.sqlite",
    "jobs": "records/jobs",
    "blobs": "records/blobs",
    "papercuts": "records/papercut.jsonl",
    "rate_limits": "records/rate-limits.jsonl",
    "workspace": "records/workspace",
}
CLIENT_FRAMES = f"{client_frames.DIR}/index.jsonl"


class Task(TypedDict):
    id: str  # "<scene>/<task>", as early_game-3/pickaxe
    version: str  # `task_version` of the three fields below: runs of one version played the same task
    scene_digest: str
    objective: str
    cap_s: float


class Agent(TypedDict):
    name: str  # "programming", or "human"
    label: str
    version: str | None  # `agent_version` of the code the agent ran; None for a human
    commit: str | None
    dirty: bool | None
    diff_sha256: str | None
    models: dict[str, str]  # alias: "route/model"
    frame_size: str | None  # the client's source frame, "854x480"
    switches: dict[str, bool | int | None]
    args: list[str]


class Trial(TypedDict):
    run_id: str
    set: str
    host: str
    player: str
    started_at: str  # UTC, when the contestant started
    ended_at: str  # UTC, when scoring stopped


class Verifier(TypedDict):
    rewards: dict[str, float]  # {"done": 1.0 or 0.0}, as Harbor's verifier result
    end: str  # done, time, contestant-ended or stopped
    done: bool
    time_to_done_s: float | None
    run_s: float
    milestones: dict[str, float]
    deaths: int
    left_region: bool


class Validity(TypedDict):
    status: str  # "ok", or "rate-limited": not a valid score (docs/LIVE_TESTS.md, "Rate limits")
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
    repl_evaluations: int
    jobs: int
    papercuts: int


class RunRecord(TypedDict):
    schema_version: Literal[1]
    task: Task
    agent: Agent
    trial: Trial
    verifier: Verifier
    validity: Validity
    usage: Usage | None  # None for a human
    files: dict[str, str]  # pointer name: path relative to the run directory, for each that exists
    evaluator_files: list[str]  # what else the evaluator's run directory holds


def utc_now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def short_digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()[:12]


def task_version(scene_digest: str, objective: str, cap_s: float) -> str:
    return short_digest([scene_digest, objective, cap_s])


def agent_version(commit: str | None, dirty: bool | None, diff_sha256: str | None) -> str | None:
    """The commit's first 12 digits, and for a dirty tree `-dirty-` and the first 8 of its diff's sha256, so two dirty trees differ."""
    if commit is None:
        return None
    return f"{commit[:12]}-dirty-{(diff_sha256 or '')[:8]}" if dirty else commit[:12]


def trace_tokens(lines: list[dict]) -> Tokens:
    """The tokens of the main loop's turns and of the model calls agent code made, summed."""
    tokens = Tokens(input=0, output=0, cache_read=0, cache_write=0)
    for line in lines:
        if line["kind"] in ("turn", "model-call") and isinstance(used := line["attrs"].get("tokens"), dict):
            for key, name in (("input", "input"), ("output", "output"), ("cache_read", "cacheRead"), ("cache_write", "cacheWrite")):
                tokens[key] += used.get(name) or 0
    return tokens


def build(result: dict, started_at: str, ended_at: str) -> RunRecord:
    """The record of a run from its `result.json` fields and, for an agent, its run records (manifest and trace)."""
    run_dir = Path(result["run_dir"])
    agent_dir = Path(result["agent_run_dir"]) if result["mode"] == "agent" else None
    manifest = json.loads((agent_dir / AGENT_FILES["agent_manifest"]).read_text()) if agent_dir else {}
    code = manifest.get("code") or {"commit": None, "dirty": None, "diffSha256": None}
    frame = result.get("source_frame_size")
    files = {"result": "result.json"} | ({"client_frames": CLIENT_FRAMES} if (run_dir / CLIENT_FRAMES).exists() else {})
    if agent_dir:
        files |= {name: os.path.relpath(agent_dir / path, run_dir) for name, path in AGENT_FILES.items() if (agent_dir / path).exists()}
    return RunRecord(
        schema_version=SCHEMA_VERSION,
        task=Task(
            id=f"{result['scenario']}/{result['task']}",
            version=task_version(result["scene_digest"], result["objective"], result["seconds"]),
            scene_digest=result["scene_digest"],
            objective=result["objective"],
            cap_s=result["seconds"],
        ),
        agent=Agent(
            name=result.get("agent", "human"),
            label=result["label"],
            version=agent_version(code["commit"], code["dirty"], code["diffSha256"]),
            commit=code["commit"],
            dirty=code["dirty"],
            diff_sha256=code["diffSha256"],
            models={alias: f"{model['route']}/{model['model']}" for alias, model in manifest.get("models", {}).items()},
            frame_size=f"{frame['width']}x{frame['height']}" if frame else None,
            switches=manifest.get("switches", {}),
            args=result.get("agent_args", []),
        ),
        trial=Trial(run_id=result["run_id"], set=result["set"], host=socket.gethostname(), player=result["player"], started_at=started_at, ended_at=ended_at),
        verifier=Verifier(
            rewards={"done": 1.0 if result["done"] else 0.0},
            end=result["end"],
            done=result["done"],
            time_to_done_s=result["time_to_done_s"],
            run_s=result["run_s"],
            milestones=result["milestones"],
            deaths=result["deaths"],
            left_region=result["left_region"],
        ),
        validity=Validity(
            status=result["status"],
            paused_s=result["paused_s"],
            unresumed_wait=result["unresumed_wait"],
            rate_limited_calls=result.get("rate_limited_calls", 0),
            agent_outcome=result.get("agent_outcome"),
        ),
        usage=None
        if agent_dir is None
        else Usage(
            cost_usd=result["cost_usd"],
            tokens=trace_tokens(json_lines(agent_dir / AGENT_FILES["trace"])),
            mind_turns=result["mind_turns"],
            model_calls=result["model_calls"],
            inputs_applied=result["inputs_applied"],
            inputs_refused=result["inputs_refused"],
            repl_evaluations=result["repl_evaluations"],
            jobs=result["jobs"],
            papercuts=result["papercuts"],
        ),
        files=files,
        evaluator_files=sorted(entry.name for entry in run_dir.iterdir() if entry.name != FILE),
    )


def write(run_dir: Path, record: RunRecord) -> None:
    (run_dir / FILE).write_text(json.dumps(record, indent=2) + "\n")


def load(path: Path) -> RunRecord:
    record = json.loads(path.read_text())
    if record.get("schema_version") != SCHEMA_VERSION:
        raise ValueError(f"{path}: schema_version {record.get('schema_version')!r}, this reader knows {SCHEMA_VERSION}")
    return cast(RunRecord, record)


def records(runs_dir: Path) -> list[RunRecord]:
    """Every run record below `runs_dir`, oldest start first."""
    return sorted((load(path) for path in runs_dir.glob(f"*/{FILE}")), key=lambda record: record["trial"]["started_at"])


def settings(agent: Agent) -> str:
    """What sets an agent's runs apart besides its code: frame size, models, the switches that are on, and flags."""
    switches = [f"{name}={value}" if not isinstance(value, bool) else name for name, value in agent["switches"].items() if value not in (False, None)]
    parts = [agent["frame_size"] or "", *(f"{alias}={model}" for alias, model in agent["models"].items()), *switches, *agent["args"]]
    return " ".join(part for part in parts if part)


def history(task_id: str, runs: Iterable[RunRecord]) -> str:
    """A table of the task's runs, one row per task version, agent version and settings, in the order each first ran.
    Done rate and times count valid runs only (`validity.status` ok)."""
    groups: dict[tuple[str, str, str], list[RunRecord]] = {}
    for record in runs:
        if record["task"]["id"] == task_id:
            key = (record["task"]["version"], record["agent"]["version"] or record["agent"]["name"], settings(record["agent"]))
            groups.setdefault(key, []).append(record)
    if not groups:
        return f"no run records of {task_id}"
    header = ("task", "cap_s", "agent", "settings", "runs", "valid", "done", "rate", "median_s", "best_s", "first", "last")
    rows = [header]
    for (version, agent, setting), group in groups.items():
        valid = [record for record in group if record["validity"]["status"] == "ok"]
        times = [time for record in valid if (time := record["verifier"]["time_to_done_s"]) is not None]
        rows.append((
            version,
            f"{group[0]['task']['cap_s']:g}",
            agent,
            setting or "-",
            str(len(group)),
            str(len(valid)),
            str(len(times)),
            f"{len(times) / len(valid):.0%}" if valid else "-",
            f"{statistics.median(times):g}" if times else "-",
            f"{min(times):g}" if times else "-",
            group[0]["trial"]["started_at"][:16].replace("T", " "),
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
