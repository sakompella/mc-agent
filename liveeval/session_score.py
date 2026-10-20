"""Scores of an open session (`liveeval/session.py`), as pure functions of the player's positions and the target log.

A target is a gold block the evaluator shows one at a time. Positions are server ticks when the telemetry plugin ran,
else the RCON sampler's samples; times are seconds after the agent started. Nothing here reaches the agent.
"""

from __future__ import annotations

import bisect
import math
import random
from collections.abc import Sequence
from dataclasses import dataclass

from liveeval.run import REACHED_WITHIN, Sample

STUCK_RADIUS = 3.0  # blocks: the feet stay inside a circle this wide
STUCK_SECONDS = 60.0  # the gate: no stay longer than this
FALL_BLOCKS = 3.0  # a drop of more than this, with no landing in between, is a fall
NEAR_CLAIM = 3.5  # a second distance for claims, beside REACHED_WITHIN
MIN_TARGETS_PER_10MIN = 3  # a guess, to check against the first sessions
SAMPLE_STEP_S = 1.0  # stays are measured on positions thinned to this spacing
TICK_GAP_CAP_S = 0.25  # a gap between telemetry ticks longer than this is a dropout, not time in a fluid
DESCENT_EPSILON = 1e-3


@dataclass(frozen=True)
class Target:
    """One gold block of the tour. `cells` are the x, y, z of the four blocks it replaced, `centre` its x, z. Times are wall clock."""

    index: int
    waypoint: int
    cells: tuple[tuple[int, int, int], ...]
    centre: tuple[float, float]
    placed_wall: float
    reached_wall: float | None = None

    def row(self) -> dict:
        return {"index": self.index, "waypoint": self.waypoint, "cells": [list(c) for c in self.cells], "centre": list(self.centre), "placed_wall": self.placed_wall, "reached_wall": self.reached_wall}


@dataclass(frozen=True)
class StuckSpan:
    start_s: float
    end_s: float
    x: float
    z: float

    @property
    def duration_s(self) -> float:
        return self.end_s - self.start_s

    def row(self) -> dict:
        return {"start_s": round(self.start_s, 1), "end_s": round(self.end_s, 1), "duration_s": round(self.duration_s, 1), "x": round(self.x, 1), "z": round(self.z, 1)}


def thin(samples: Sequence[Sample], step: float = SAMPLE_STEP_S) -> list[Sample]:
    """One sample per `step` seconds, and always the last, so a stay that lasts to the end of the run is measured to its end."""
    kept: list[Sample] = []
    for s in samples:
        if not kept or s.t - kept[-1].t >= step:
            kept.append(s)
    if samples and kept[-1] is not samples[-1]:
        kept.append(samples[-1])
    return kept


Circle = tuple[float, float, float]  # centre x, centre z, radius
CIRCLE_SLACK = 1e-9


def _inside(c: Circle, x: float, z: float) -> bool:
    return math.hypot(x - c[0], z - c[1]) <= c[2] + CIRCLE_SLACK


def _through_two(a: tuple[float, float], b: tuple[float, float]) -> Circle:
    return (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, math.dist(a, b) / 2


def _through_three(a: tuple[float, float], b: tuple[float, float], c: tuple[float, float]) -> Circle:
    d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]))
    if abs(d) < CIRCLE_SLACK:  # in a line: the widest pair spans them
        return max((_through_two(a, b), _through_two(a, c), _through_two(b, c)), key=lambda circle: circle[2])
    ux = ((a[0] ** 2 + a[1] ** 2) * (b[1] - c[1]) + (b[0] ** 2 + b[1] ** 2) * (c[1] - a[1]) + (c[0] ** 2 + c[1] ** 2) * (a[1] - b[1])) / d
    uz = ((a[0] ** 2 + a[1] ** 2) * (c[0] - b[0]) + (b[0] ** 2 + b[1] ** 2) * (a[0] - c[0]) + (c[0] ** 2 + c[1] ** 2) * (b[0] - a[0])) / d
    return ux, uz, math.dist((ux, uz), a)


def enclosing_circle(points: Sequence[tuple[float, float]]) -> Circle:
    """The smallest circle with every point inside (Welzl's algorithm in its incremental form; the shuffle, with a fixed seed, keeps it linear in expectation)."""
    shuffled = list(points)
    random.Random(0).shuffle(shuffled)
    circle: Circle = (0.0, 0.0, -1.0)
    for i, p in enumerate(shuffled):
        if _inside(circle, *p):
            continue
        circle = (p[0], p[1], 0.0)
        for j, q in enumerate(shuffled[:i]):
            if _inside(circle, *q):
                continue
            circle = _through_two(p, q)
            for r in shuffled[:j]:
                if not _inside(circle, *r):
                    circle = _through_three(p, q, r)
    return circle


def stuck_spans(samples: Sequence[Sample], radius: float = STUCK_RADIUS, min_s: float = STUCK_SECONDS) -> tuple[list[StuckSpan], float]:
    """(the stays longer than `min_s`, the longest stay in seconds). A stay is a run of samples that fit in some circle of `radius` blocks,
    horizontally. A stay starts at the first sample that is not part of the stay before it, and runs while the smallest circle round its
    samples keeps within `radius`. A long stay is reported once and the scan resumes after it, so spans never overlap."""
    points = thin(samples)
    spans: list[StuckSpan] = []
    longest, i = 0.0, 0
    while i < len(points):
        window = [(points[i].x, points[i].z)]
        circle, last = (window[0][0], window[0][1], 0.0), i
        while last + 1 < len(points):
            n = (points[last + 1].x, points[last + 1].z)
            if not _inside(circle, *n):
                grown = enclosing_circle([*window, n])
                if grown[2] > radius:
                    break
                circle = grown
            window.append(n)
            last += 1
        length = points[last].t - points[i].t
        longest = max(longest, length)
        if length > min_s:
            spans.append(StuckSpan(points[i].t, points[last].t, circle[0], circle[1]))
            i = last + 1
        else:
            i += 1
    return spans, longest


def falls(samples: Sequence[Sample], min_drop: float = FALL_BLOCKS) -> int:
    """Drops of more than `min_drop` blocks without a landing: runs of samples whose y keeps going down. Walking down stairs or a slope
    lands between steps, and a jump falls about 1.25, so neither counts."""
    count, top, counted = 0, None, False
    for before, now in zip(samples, samples[1:]):
        if now.y < before.y - DESCENT_EPSILON:
            top = before.y if top is None else top
            if not counted and top - now.y > min_drop:
                count, counted = count + 1, True
        else:
            top, counted = None, False
    return count


def fluid_seconds(ticks: Sequence[dict]) -> float:
    """Time the server's tick events say the player was in water, from the gaps between ticks."""
    total = 0.0
    for before, now in zip(ticks, ticks[1:]):
        if before["in_water"]:
            total += min((now["ms"] - before["ms"]) / 1000, TICK_GAP_CAP_S)
    return round(total, 1)


def tour_index(placed: int, waypoints: int) -> int:
    """The waypoint of the `placed`-th target: forward through the list, then back, so every hop is one the survey spaced and checked."""
    if waypoints < 2:
        return 0
    period = 2 * (waypoints - 1)
    step = placed % period
    return step if step < waypoints else period - step


def target_stats(targets: Sequence[Target], started_wall: float, end_wall: float) -> dict:
    """Times run from the later of the target's placement and the agent's start, to its reach or to the end of the run for the last open one."""
    def span(t: Target) -> float:
        return (t.reached_wall if t.reached_wall is not None else end_wall) - max(t.placed_wall, started_wall)

    reached = [t for t in targets if t.reached_wall is not None]
    times = sorted(round(span(t), 1) for t in reached)
    run_s = end_wall - started_wall
    return {
        "targets_placed": len(targets),
        "targets_reached": len(reached),
        "targets_per_10min": round(len(reached) / run_s * 600, 2) if run_s > 0 else 0.0,
        "time_to_target_s": times,
        "time_to_target_median_s": times[len(times) // 2] if times else None,
        "time_to_target_max_s": times[-1] if times else None,
        "longest_without_reach_s": round(max((span(t) for t in targets), default=0.0), 1),
    }


def claim_stats(claim_walls: Sequence[float], targets: Sequence[Target], samples: Sequence[Sample], started_wall: float) -> dict:
    """How many claims the agent made, and how many came with the player within REACHED_WITHIN and NEAR_CLAIM of the target then shown. Informational."""
    times = [s.t for s in samples]
    within, near = 0, 0
    for wall in claim_walls:
        shown = next((t for t in targets if t.placed_wall <= wall and (t.reached_wall is None or wall <= t.reached_wall)), None)
        if shown is None or not samples:
            continue
        at = min(bisect.bisect_left(times, wall - started_wall), len(samples) - 1)
        distance = math.dist((samples[at].x, samples[at].z), shown.centre)
        within += distance <= REACHED_WITHIN
        near += distance <= NEAR_CLAIM
    return {"count": len(claim_walls), "within_2_5": within, "within_3_5": near}


def gate(spans: Sequence[StuckSpan], deaths: int, targets_per_10min: float, complete: bool = True) -> dict:
    """The pass rule of one session. `pace_ok` is there so that no stuck span and no death cannot pass by standing still. `complete` is false
    unless the session ran its full requested duration, ended normally at its time limit with status "ok", and was server-scored."""
    checks = {"complete": complete, "no_stuck_span": not spans, "no_death": deaths == 0, "pace_ok": targets_per_10min >= MIN_TARGETS_PER_10MIN}
    return {**checks, "passed": all(checks.values())}
