"""Stage a subsample of run frames for SAM 3.1 on the M4.

    python -m sam3_baseline.sample --out <dir>

Every run contributes at most one window of consecutive decision frames, so adjacent-pair statistics never
span a gap. Windows from runs whose scene can be rebuilt and whose server.jsonl gives a pose (box scoring
against projected truth) are drawn per family; windows from the remaining runs fill the rest. Frames are
symlinked into <out>/images so detect --frames-file reads them like any staged set.
"""

import argparse
import json
import random
from dataclasses import asdict, replace
from pathlib import Path

from sam3_baseline import labeler
from sam3_baseline.frames import Frame, all_run_frames, repo_root

WINDOW = 10
MIN_WINDOW = 6
MIN_SCORABLE = 3
SCORED_PER_FAMILY = {"gold": 30, "lava": 8, "cliff": 3, "lava_side": 3, "two_pools": 3, "wall": 3, "search": 2}
OTHER_WINDOWS = 16


def windows_of(frames: list[Frame]) -> list[list[Frame]]:
    if MIN_WINDOW <= len(frames) < WINDOW:
        return [frames]
    return [frames[i : i + WINDOW] for i in range(0, len(frames) - WINDOW + 1, WINDOW)]


def pick(rng: random.Random, candidates: list[tuple[str, list[Frame]]], count: int) -> list[tuple[str, list[Frame]]]:
    rng.shuffle(candidates)
    return candidates[:count]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--seed", type=int, default=0)
    args = parser.parse_args()
    rng = random.Random(args.seed)
    runs_dir = repo_root() / "logs/runs"

    by_run: dict[str, list[Frame]] = {}
    for frame in all_run_frames(runs_dir):
        by_run.setdefault(frame.run, []).append(frame)

    scored: dict[str, list[tuple[str, list[Frame]]]] = {}
    other: list[tuple[str, list[Frame]]] = []
    for run, frames in sorted(by_run.items()):
        try:
            family = json.loads((runs_dir / run / "result.json").read_text())["family"]
            truth = labeler.run_truth(runs_dir / run, [asdict(f) for f in frames])
        except (FileNotFoundError, KeyError):
            family, truth = None, {}
        candidates = windows_of(frames)
        if not candidates:
            continue
        good = [w for w in candidates if sum(f.frame_id in truth for f in w) >= MIN_SCORABLE]
        if family and good:
            scored.setdefault(family, []).append((family, rng.choice(good)))
        elif not family:
            other.append(("unscored", rng.choice(candidates)))

    chosen = [w for family, quota in SCORED_PER_FAMILY.items() for w in pick(rng, scored.get(family, []), quota)]
    chosen += pick(rng, other, OTHER_WINDOWS)

    images = args.out / "images"
    images.mkdir(parents=True, exist_ok=True)
    rows = []
    for stratum, window in chosen:
        for frame in window:
            link = images / Path(frame.path).name
            if not link.exists():
                link.symlink_to(frame.path)
            rows.append(replace(frame, labels={**frame.labels, "stratum": stratum}).to_json())
    (args.out / "frames.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    print(f"{len(rows)} frames in {len(chosen)} windows of {len({r['run'] for r in rows})} runs")


if __name__ == "__main__":
    main()
