"""The player's positions from the evaluator's server telemetry (`server.jsonl`, docs/LOGS.md): one run's path, and heatmaps over runs.

This is evaluator data. The agent never sees it.
A sample's `at` is milliseconds since the epoch on the evaluator's clock, the clock the run's records use: the server's time less the
clock offset `liveeval` measured (`result.json`, `server.clock_offset_s`). A heatmap cell is one block column, `floor(x)` by `floor(z)`.
"""

import json
import math
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import date
from functools import lru_cache
from pathlib import Path
from typing import TypedDict

SERVER_TICK_S = 0.05


class Sample(TypedDict):
    at: int
    x: float
    y: float
    z: float


class Track(TypedDict):
    """The player's feet every `sampleS` seconds of server time, and when it died."""

    sampleS: float
    samples: list[Sample]
    deaths: list[int]


class Cell(TypedDict):
    """`dwellS`: seconds the player's feet were in the column, summed over the runs. `visits`: times it came into it from another column."""

    x: int
    z: int
    dwellS: float
    visits: int


class TrackedRun(TypedDict):
    """A run the evaluator recorded positions for, with what the heatmap filters on and how it ended (`result.json`)."""

    id: str
    task: str | None
    scene: str
    agent: str
    label: str | None
    set: str
    frame: str | None
    date: str
    region: list[int] | None
    end: str | None
    done: bool
    timeToDoneS: float | None
    runS: float | None


class HeatRun(TrackedRun):
    """A chosen run with its own cells, which the page adds up over the runs it shows, and its path. `replay`: the viewer has its records."""

    replay: bool
    sampleS: float
    cells: list[Cell]
    path: list[tuple[float, float]]


class Heatmap(TypedDict):
    runs: list[HeatRun]
    options: dict[str, list[str]]


def read_track(text: str, player: str, clock_offset_s: float) -> Track:
    events = [json.loads(line) for line in text.splitlines() if line.strip()]
    start = next(event for event in events if event["type"] == "run_start")
    offset_ms = clock_offset_s * 1000
    mine = [event for event in events if event.get("player") == player]
    return {
        "sampleS": start["sample_every_ticks"] * SERVER_TICK_S,
        "samples": [
            {"at": round(e["ms"] - offset_ms), "x": round(e["x"], 2), "y": round(e["y"], 2), "z": round(e["z"], 2)} for e in mine if e["type"] == "tick"
        ],
        "deaths": [round(e["ms"] - offset_ms) for e in mine if e["type"] == "death"],
    }


def _recorded(eval_dir: Path) -> dict | None:
    """The run's result when the evaluator kept its telemetry."""
    try:
        result = json.loads((eval_dir / "result.json").read_text())
    except FileNotFoundError:
        return None
    return result if (result.get("server") or {}).get("status") == "ok" and (eval_dir / "server.jsonl").is_file() else None


@lru_cache(maxsize=256)
def _track(path: Path, mtime_ns: int, player: str, clock_offset_s: float) -> Track:
    return read_track(path.read_text(), player, clock_offset_s)


def track(eval_dir: Path) -> Track | None:
    """The run's track, or None when the evaluator kept no telemetry for it. A run file never changes once written, so tracks are cached."""
    result = _recorded(eval_dir)
    if result is None:
        return None
    path = eval_dir / "server.jsonl"
    return _track(path, path.stat().st_mtime_ns, result.get("player") or result.get("set") or "lamo", result["server"]["clock_offset_s"])


def tracked_run(eval_dir: Path, result: dict) -> TrackedRun:
    size = result.get("source_frame_size")
    return {
        "id": eval_dir.name,
        "task": result.get("task"),
        "scene": result["scenario"],
        "agent": "human" if result.get("mode") == "human" else result.get("agent") or "controller",
        "label": result.get("label"),
        "set": result.get("set") or "lamo",
        "frame": f"{size['width']}x{size['height']}" if size else None,
        "date": date(int(eval_dir.name[:4]), int(eval_dir.name[4:6]), int(eval_dir.name[6:8])).isoformat(),
        "region": result.get("region"),
        "end": result.get("end"),
        "done": result.get("done") is True,
        "timeToDoneS": result.get("time_to_done_s"),
        "runS": result.get("run_s"),
    }


def tracked_runs(evals_root: Path) -> list[TrackedRun]:
    return sorted((tracked_run(d, result) for d in evals_root.iterdir() if d.is_dir() and (result := _recorded(d))), key=lambda run: run["id"])


@dataclass(frozen=True)
class Filters:
    """Which runs a heatmap covers. An unset field matches every run; dates are inclusive."""

    task: str | None = None
    scene: str | None = None
    agent: str | None = None
    frame: str | None = None
    since: date | None = None
    until: date | None = None

    @classmethod
    def parse(cls, query: dict[str, str]) -> "Filters":
        def day(name: str) -> date | None:
            return date.fromisoformat(query[name]) if query.get(name) else None

        return cls(query.get("task") or None, query.get("scene") or None, query.get("agent") or None, query.get("frame") or None, day("since"), day("until"))

    def admit(self, run: TrackedRun) -> bool:
        day = date.fromisoformat(run["date"])
        fields = (("task", self.task), ("scene", self.scene), ("agent", self.agent), ("frame", self.frame))
        return all(wanted is None or run[name] == wanted for name, wanted in fields) and (self.since or day) <= day <= (self.until or day)


def cells(tracks: Iterable[Track]) -> list[Cell]:
    dwell: defaultdict[tuple[int, int], float] = defaultdict(float)
    visits: Counter[tuple[int, int]] = Counter()
    for one in tracks:
        previous = None
        for sample in one["samples"]:
            cell = (math.floor(sample["x"]), math.floor(sample["z"]))
            dwell[cell] += one["sampleS"]
            if cell != previous:
                visits[cell] += 1
            previous = cell
    return [{"x": x, "z": z, "dwellS": round(seconds, 2), "visits": visits[(x, z)]} for (x, z), seconds in sorted(dwell.items())]


def path(one: Track) -> list[tuple[float, float]]:
    """Where the feet came into each column, then where they ended: the run's path at the heatmap's resolution."""
    points: list[tuple[float, float]] = []
    previous = None
    for sample in one["samples"]:
        cell = (math.floor(sample["x"]), math.floor(sample["z"]))
        if cell != previous:
            points.append((sample["x"], sample["z"]))
        previous = cell
    if one["samples"] and points[-1] != (last := (one["samples"][-1]["x"], one["samples"][-1]["z"])):
        points.append(last)
    return points


def heatmap(evals_root: Path, filters: Filters, replayable: Callable[[str], bool]) -> Heatmap:
    every = tracked_runs(evals_root)
    chosen = [(run, one) for run in every if filters.admit(run) and (one := track(evals_root / run["id"]))]
    options = {name: sorted({value for run in every if (value := run[name]) is not None}) for name in ("task", "scene", "agent", "frame")}
    return {
        "runs": [{**run, "replay": replayable(run["id"]), "sampleS": one["sampleS"], "cells": cells([one]), "path": path(one)} for run, one in chosen],
        "options": options,
    }
