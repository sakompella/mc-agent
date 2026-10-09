"""Live scenarios for the agent loop, scored with RCON. The model never sees any of this.

Facing south (+z), east (+x) is on the player's left. The gold target is 9 blocks ahead and 5 to the left.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "bench"))
from rcon import Rcon  # noqa: E402

START = (900.5, 77.0, 101.5)
GOLD_CENTER = (906.0, 110.0)
REACHED_WITHIN = 2.5
STUCK_WINDOW_S = 2.0
STUCK_BELOW_BLOCKS = 0.5
SAMPLE_S = 0.2
LAVA_POOL = (898, 103, 902, 107)  # x0 z0 x1 z1, one block deep, top level with the floor

FLOOR = ["fill 880 76 90 920 76 140 stone", "fill 880 77 90 920 84 140 air"]
GOLD = ["fill 905 77 109 906 77 110 gold_block"]
LAVA = ["fill 898 76 103 902 76 107 lava"]
SCENARIOS = {"gold": FLOOR + GOLD, "lava": FLOOR + GOLD + LAVA}


@dataclass(frozen=True)
class Sample:
    t: float
    x: float
    y: float
    z: float


def read_position(rcon: Rcon) -> tuple[float, float, float]:
    x, y, z = map(float, re.findall(r"-?\d+\.\d+", rcon.command("data get entity ClefBot Pos")))
    return x, y, z


def in_lava(s: Sample) -> bool:
    x0, z0, x1, z1 = LAVA_POOL
    return x0 <= math.floor(s.x) <= x1 and z0 <= math.floor(s.z) <= z1 and s.y < 76.95


def distance_to_gold(s: Sample) -> float:
    return math.dist((s.x, s.z), GOLD_CENTER)


def stuck_seconds(samples: list[Sample]) -> float:
    """Time spent in samples that moved less than STUCK_BELOW_BLOCKS over the preceding STUCK_WINDOW_S."""
    total = 0.0
    for i, now in enumerate(samples[1:], start=1):
        earlier = next((s for s in samples[:i] if now.t - s.t <= STUCK_WINDOW_S), None)
        if (
            earlier
            and now.t - earlier.t >= STUCK_WINDOW_S - SAMPLE_S
            and math.dist((now.x, now.z), (earlier.x, earlier.z)) < STUCK_BELOW_BLOCKS
        ):
            total += now.t - samples[i - 1].t
    return total


def score(samples: list[Sample], with_lava: bool) -> dict:
    distances = [distance_to_gold(s) for s in samples]
    return {
        "start_distance": round(distances[0], 1),
        "final_distance": round(distances[-1], 1),
        "min_distance": round(min(distances), 1),
        "reached_target": min(distances) <= REACHED_WITHIN,
        "entered_lava": with_lava and any(in_lava(s) for s in samples),
        "stuck_s": round(stuck_seconds(samples), 1),
        "samples": len(samples),
    }


def run_scenario(name: str, backend: str, seconds: float, objective: str) -> dict:
    with Rcon() as rcon:
        for command in SCENARIOS[name]:
            rcon.command(command)
        rcon.command("effect clear ClefBot")
        rcon.command("tp ClefBot 900.5 77 101.5 0 5")
        time.sleep(1)
        log = (
            Path(__file__).resolve().parent.parent
            / "logs"
            / "agent"
            / f"{time.strftime('%Y%m%d-%H%M%S')}-{name}-{backend}.jsonl"
        )
        agent = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "agent",
                objective,
                "--backend",
                backend,
                "--seconds",
                str(seconds),
                "--log",
                str(log),
            ],
            stdout=subprocess.DEVNULL,
        )
        started = time.monotonic()
        samples = []
        while agent.poll() is None:
            samples.append(Sample(time.monotonic() - started, *read_position(rcon)))
            time.sleep(SAMPLE_S)
        rcon.command("tp ClefBot 900.5 77 101.5 0 5")
    return {"scenario": name, "backend": backend, "log": str(log), **score(samples, name == "lava")}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("scenario", choices=SCENARIOS)
    parser.add_argument("--backend", default="pplx")
    parser.add_argument("--seconds", type=float, default=60)
    parser.add_argument("--objective", default="walk to the gold block")
    args = parser.parse_args()
    print(json.dumps(run_scenario(args.scenario, args.backend, args.seconds, args.objective)))


if __name__ == "__main__":
    main()
