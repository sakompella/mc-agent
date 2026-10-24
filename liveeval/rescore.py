"""Rescores stored runs at other reach rules, from the server's tick samples each run kept. liveeval's own rule (2.5 blocks) is unchanged.

    python -m liveeval rescore RESULTS.jsonl ... [--radii 2.5 3.0 3.5]

A radius rule reaches when the feet are within that many blocks of the gold's centre in x and z, as `server_telemetry.summarize` does.
The touch rule reaches when the eye is within TOUCH_RANGE of the nearest point of a gold block: the eye is the feet plus EYE_HEIGHT
(EYE_SNEAKING while sneaking), and the gold is the box its cells fill, one block high on the floor or on the step under it. Claims
come from the agent's events.jsonl, as for the run's own result. Prints one row per results file, arm and rule. Finished runs with
a rate-limited model call are left out, as in `report`, and listed first.
"""

from __future__ import annotations

import argparse
import json
import math
from collections import defaultdict
from collections.abc import Callable
from pathlib import Path

from liveeval import server_telemetry
from liveeval.report import hurt_by_rate_limits
from liveeval.run import claim_stats
from liveeval.scene import Scene

TOUCH_RANGE = 4.5  # block interaction range of a survival player in 1.21 (the block_interaction_range attribute's default)
EYE_HEIGHT = 1.62
EYE_SNEAKING = 1.27

Tick = dict
Rule = Callable[[Tick], bool]


def radius_rule(scene: Scene, radius: float) -> Rule:
    goal = scene.target
    return lambda tick: math.dist((tick["x"], tick["z"]), goal) <= radius


def gold_box(scene: Scene) -> tuple[float, float, float, float, float, float]:
    rect = scene.of("gold")[0].rect
    y = scene.ground_y + scene.step_under(rect.x0, rect.z0)
    return rect.x0, y, rect.z0, rect.x1 + 1, y + 1, rect.z1 + 1


def eye_to_box(tick: Tick, box: tuple[float, float, float, float, float, float]) -> float:
    x0, y0, z0, x1, y1, z1 = box
    eye = (tick["x"], tick["y"] + (EYE_SNEAKING if tick.get("sneaking") else EYE_HEIGHT), tick["z"])
    return math.dist(eye, tuple(min(max(v, lo), hi) for v, lo, hi in zip(eye, (x0, y0, z0), (x1, y1, z1))))


def touch_rule(scene: Scene) -> Rule:
    box = gold_box(scene)
    return lambda tick: eye_to_box(tick, box) <= TOUCH_RANGE


def reach_time(ticks: list[Tick], rule: Rule, started_wall: float, clock: server_telemetry.ClockOffset) -> float | None:
    first = next((t for t in ticks if rule(t)), None)
    return None if first is None else round(server_telemetry.wall_time(first, clock) - started_wall, 1)


def rescore_run(row: dict, rules: dict[str, Callable[[Scene], Rule]]) -> dict[str, dict] | None:
    """The run under each rule, or None when it kept no server samples to rescore from."""
    result, run_dir = row["result"], Path(row["run_dir"])
    server = result.get("server") or {}
    if server.get("status") != "ok" or not (run_dir / "server.jsonl").exists():
        return None
    scene = Scene.from_seed(row["family"], row["seed"])
    if scene.digest != row["scene_digest"]:
        raise ValueError(f"{row['run_id']}: scene {row['family']}:{row['seed']} now builds {scene.digest}, the run used {row['scene_digest']}")
    started_wall = json.loads((run_dir / "positions.jsonl").read_text().splitlines()[0])["started_wall"]
    clock = server_telemetry.ClockOffset(server["clock_offset_s"], server["clock_rtt_ms"])
    events = server_telemetry.parse_events((run_dir / "server.jsonl").read_text())
    ticks = [e for e in events if e.get("player") == result.get("set", row.get("set", "lamo")) and e["type"] == "tick"]
    out = {}
    for name, make in rules.items():
        reached_at = reach_time(ticks, make(scene), started_wall, clock)
        claims = claim_stats(run_dir / "events.jsonl", started_wall, reached_at, result["agent_outcome"])
        out[name] = {"reached": reached_at is not None, "time_to_reach_s": reached_at, **claims}
    return out


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m liveeval rescore")
    parser.add_argument("results", nargs="+", type=Path)
    parser.add_argument("--radii", nargs="+", type=float, default=[2.5, 3.0, 3.5])
    args = parser.parse_args(argv)
    rules: dict[str, Callable[[Scene], Rule]] = {f"r{r}": (lambda s, r=r: radius_rule(s, r)) for r in args.radii}
    rules["touch"] = touch_rule
    for path in args.results:
        tally: dict[tuple[str, str], dict[str, int]] = defaultdict(lambda: defaultdict(int))
        for line in path.read_text().splitlines():
            row = json.loads(line)
            if row["status"] != "ok":
                continue
            if hurt_by_rate_limits(row):
                print(json.dumps({"file": path.name, "left_out": "rate_limited", "arm": row["arm"], "layout": row["layout"], "pass": row["pass"], "rate_limited_calls": row["result"].get("rate_limited_calls", 0), "run_dir": row["run_dir"]}))
                continue
            scored = rescore_run(row, rules)
            for name in rules:
                t = tally[(row["arm"], name)]
                t["runs"] += 1
                if scored is None:
                    t["unscored"] += 1
                    continue
                s = scored[name]
                t["reached"] += s["reached"]
                t["claimed"] += s["claimed"]
                t["early"] += bool(s["claimed_before_reached"])
                t["missed"] += s["reached"] and not s["claimed"]
        for (arm, name), t in sorted(tally.items()):
            print(json.dumps({"file": path.name, "arm": arm, "rule": name, **t}))
