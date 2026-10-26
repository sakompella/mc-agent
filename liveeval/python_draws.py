"""Export the Python evaluator's seeded draws without connecting to a game.

Frozen with its imports at the immutable python-draws tag.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict
from pathlib import Path

# Direct execution must import this checkout, not the caller's liveeval package.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from liveeval import bench_scoring, bench_tasks  # noqa: E402
from liveeval.scene import FAMILIES, Scene  # noqa: E402


def verifier_data(verifier: bench_scoring.Verifier) -> dict:
    fields = {
        bench_scoring.Advancement: ("advancement",),
        bench_scoring.Holds: ("items", "at_least", "holder"),
        bench_scoring.Score: ("criterion", "at_least", "exactly", "quiet_s", "objective"),
        bench_scoring.Near: ("other", "within"),
        bench_scoring.Answer: ("asker", "question", "answer"),
        bench_scoring.PeakRate: ("criteria", "window_s", "poll_s"),
    }
    return {"kind": type(verifier).__name__, "poll_s": verifier.poll_s, **{name: getattr(verifier, name) for name in fields[type(verifier)]}}


def draw(name: str, seed: int) -> dict:
    if name in FAMILIES:
        scene = Scene.from_seed(name, seed)
        return {"kind": "scene", **asdict(scene), "commands": scene.commands(), "digest": scene.digest}
    task = bench_tasks.TASKS[name]
    drawn = task.drawn(seed)
    return {
        "kind": "bench",
        "task": name,
        "seed": seed,
        "revision": task.revision,
        "cap_s": task.cap_s,
        "rules": asdict(task.rules),
        "objective": drawn.objective,
        "setup": [{"kind": "command", "command": item} if isinstance(item, str) else {"kind": "place", **asdict(item)} for item in drawn.setup],
        "bots": [asdict(bot) for bot in drawn.bots],
        "drawn": drawn.drawn,
        "verifier": verifier_data(drawn.verifier(lambda: [])),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name", choices=(*bench_tasks.TASKS, *FAMILIES))
    parser.add_argument("seed", type=int)
    args = parser.parse_args()
    print(json.dumps(draw(args.name, args.seed), sort_keys=True, allow_nan=False))


if __name__ == "__main__":
    main()
