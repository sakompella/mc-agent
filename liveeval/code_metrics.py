"""What the agent's code did in one run, counted from records the runtime already keeps: the trace's execution, game-action, model-call, turn, bash and
papercut lines, and the programs left in the workspace saved at the end. It describes; no number here is a score. docs/LIVE_TESTS.md, "Code metrics".

A program is a source (its sha256); a program path is where the agent kept it. The played window runs from the first trace line to the post-run
phase (the end of the trace when there is none), and every count but `papercuts` leaves out what started after it.
"""

from __future__ import annotations

import math
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import TypedDict

LONG_EXECUTION_S = 30
PROGRAM_SUFFIXES = (".ts", ".js")
GAME_ACTIONS = frozenset({"move", "look", "interact", "gui.click", "say", "stop"})
REFUSAL_KINDS = {"bad-request": "BadArgument", "execution-ended": "Cancelled", "no-control": "NoControl", "client-gone": "ClientGone", "busy": "Busy"}  # the SDK's kind of a refusal code (mcsdk/src/refusal.ts)
AI_CALLS = ("ai.generate", "ai.decide", "ai.fork")

Interval = tuple[float, float]


class Papercuts(TypedDict):
    play: int
    post_run: int


class Percentiles(TypedDict):
    count: int
    p50: float
    p90: float
    p99: float


class CodeMetrics(TypedDict):
    executions: int
    distinct_programs: int
    reruns: int  # executions of a source that had already run
    revisions: dict[str, int]  # per program path, the sources it ran
    lines_left: int | None  # lines in the programs left in the workspace at the end; None when none was saved
    game_requests: int  # game actions programs sent
    long_run_share: float | None  # of those, the share sent by executions that lived over LONG_EXECUTION_S; None with none sent
    program_s: float  # at least one program running
    turn_s: float  # the main model in a turn
    idle_s: float  # no turn, bash command or program running
    plumbing_errors: dict[str, int]  # per kind, the executions whose requests met it, answered by the bridge or refused by the broker
    ai_calls: dict[str, int]  # by API
    first_input_s: float | None  # from the first line to the first game action
    first_revision_s: float | None  # from the first line to the first run of a program path with a source other than its last
    papercuts: Papercuts
    latency: dict[str, Percentiles]  # per stage with samples, its percentiles in milliseconds (fps per frame second)


def seconds(stamp: str) -> float:
    return datetime.fromisoformat(stamp).timestamp()


def span(line: dict) -> Interval | None:
    return None if line["end"] is None else (seconds(line["start"]), seconds(line["end"]))


def union(intervals: list[Interval]) -> list[Interval]:
    merged: list[Interval] = []
    for start, end in sorted(intervals):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return merged


def covered(intervals: list[Interval], window: Interval) -> float:
    clipped = [(max(start, window[0]), min(end, window[1])) for start, end in intervals]
    return sum(end - start for start, end in union([(start, end) for start, end in clipped if start < end]))


def percentiles(samples: list[float]) -> Percentiles:
    """Nearest-rank percentiles of a nonempty list."""
    ordered = sorted(samples)

    def rank(p: int) -> float:
        return round(ordered[math.ceil(p / 100 * len(ordered)) - 1], 1)

    return Percentiles(count=len(ordered), p50=rank(50), p90=rank(90), p99=rank(99))


def is_pulse(line: dict) -> bool:
    """A click, key or turn, answered when applied; a hold is answered when it ends."""
    return "durationMs" not in line["attrs"] and "durationMs" not in (line["attrs"].get("input") or {})


def between(start: float | None, end: float | None) -> float | None:
    return None if start is None or end is None else end - start


def latency(played: list[dict]) -> dict[str, Percentiles]:
    """The stages of each game action and observation, from the timestamps the broker puts in its trace line (docs/LOGS.md, "Latency")."""
    samples: dict[str, list[float]] = {}
    for line in played:
        attrs = line["attrs"]
        start, end = seconds(line["start"]) * 1000, None if line["end"] is None else seconds(line["end"]) * 1000
        sent = attrs.get("sentAt", start)
        stages: dict[str, float | None] = {}
        if line["kind"] == "observation":
            stages = {"observe": between(sent, end), "frame_age": between(attrs.get("frameCapturedAt"), end)}
        elif line["kind"] == "game-action" and isinstance(attrs.get("latency"), dict):
            stamps = attrs["latency"]
            frame = (stamps.get("firstFrame") or {}).get("at")
            stages = {
                "sdk_to_broker": between(sent, start),
                "broker_to_bridge": between(start, stamps.get("bridgeSentAt")),
                "bridge_to_mod": between(stamps.get("bridgeSentAt"), stamps.get("modReceivedAt")),
                "mod_to_tick": between(stamps.get("modReceivedAt"), stamps.get("appliedAt")),
                "tick_to_answer": between(stamps.get("appliedAt"), end) if is_pulse(line) else None,
                "tick_to_frame": between(stamps.get("appliedAt"), frame),
                "action_to_frame": between(sent, frame),
                "fps": stamps.get("fps"),
                "tick_interval": stamps.get("tickIntervalMs"),
            }
        for stage, value in stages.items():
            if value is not None:
                samples.setdefault(stage, []).append(value)
    return {stage: percentiles(values) for stage, values in sorted(samples.items())}


def lines_left(workspace: Path) -> int:
    programs = [
        path
        for path in workspace.rglob("*")
        if path.suffix in PROGRAM_SUFFIXES and path.is_file() and not any(part.startswith(".") or part == "node_modules" for part in path.relative_to(workspace).parts)
    ]
    return sum(len(path.read_text(errors="replace").splitlines()) for path in programs)


def of_run(trace: list[dict], workspace: Path) -> CodeMetrics:
    """`trace` is the run's trace lines in the order written; `workspace` the directory saved at the end."""
    starts = [seconds(line["start"]) for line in trace]
    t0 = min(starts, default=0.0)
    post_run = next((seconds(line["start"]) for line in trace if line["kind"] == "phase" and line["name"] == "post-run"), None)
    ends = [end for line in trace if (end := span(line))]
    window = (t0, post_run if post_run is not None else max((end for _, end in ends), default=t0))
    cutoff = post_run if post_run is not None else float("inf")
    played = [line for line in trace if seconds(line["start"]) < cutoff]
    after = [line for line in trace if seconds(line["start"]) >= cutoff]

    def of_kind(kind: str) -> list[dict]:
        return [line for line in played if line["kind"] == kind]

    executions = sorted(of_kind("execution"), key=lambda line: line["start"])
    sources = [line["attrs"]["source"] for line in executions if line["attrs"].get("source")]
    ran_at: dict[str, list[str]] = {}
    first_revision: float | None = None
    for line in executions:
        path, source = line["attrs"].get("program"), line["attrs"].get("source")
        if path and source:
            before = ran_at.setdefault(path, [])
            if before and before[-1] != source and first_revision is None:
                first_revision = seconds(line["start"]) - t0
            before.append(source)
    actions = of_kind("game-action")
    lifetime = {line["execution"]: (end - start) for line in executions if (interval := span(line)) for start, end in [interval]}
    long_actions = sum(lifetime.get(line["execution"], 0) > LONG_EXECUTION_S for line in actions)
    intervals = {kind: [interval for line in of_kind(kind) if (interval := span(line))] for kind in ("execution", "turn", "bash")}
    busy = sum(intervals.values(), [])
    plumbing_errors = {
        (line["execution"], line["attrs"]["error"] if line["kind"] == "game-action" else REFUSAL_KINDS.get(line["attrs"]["code"], line["attrs"]["code"]))
        for line in played
        if (line["kind"] == "game-action" and line["status"] in ("error", "unknown") and "error" in line["attrs"])
        or (line["kind"] == "event" and line["status"] == "refused" and (line["name"] in GAME_ACTIONS or line["name"] == "request" and line["attrs"]["code"] == "bad-request"))
    }
    return CodeMetrics(
        executions=len(executions),
        distinct_programs=len(set(sources)),
        reruns=len(sources) - len(set(sources)),
        revisions={path: len(set(ran)) for path, ran in sorted(ran_at.items())},
        lines_left=lines_left(workspace) if workspace.is_dir() else None,
        game_requests=len(actions),
        long_run_share=round(long_actions / len(actions), 3) if actions else None,
        program_s=round(covered(intervals["execution"], window), 3),
        turn_s=round(covered(intervals["turn"], window), 3),
        idle_s=round((window[1] - window[0]) - covered(busy, window), 3),
        plumbing_errors=dict(sorted(Counter(kind for _, kind in plumbing_errors).items())),
        ai_calls=dict(sorted(Counter(line["name"] for line in of_kind("model-call") if line["name"] in AI_CALLS).items())),
        first_input_s=round(seconds(actions[0]["start"]) - t0, 3) if actions else None,
        first_revision_s=None if first_revision is None else round(first_revision, 3),
        papercuts=Papercuts(
            play=sum(line["kind"] == "papercut" for line in played),
            post_run=sum(line["kind"] == "papercut" for line in after),
        ),
        latency=latency(played),
    )
