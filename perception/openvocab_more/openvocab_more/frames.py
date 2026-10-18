"""Frame sources: the labeled eval set and decision frames from live-run logs.

A frame is one 640x360 PNG with an id, a source and the labels or timing needed
for analysis. Labels come from eval/manifest.jsonl (ground truth built by RCON
commands at generation time). Run frames carry the capture time of the decision
they were shown to; server.jsonl in the run directory has the player state per
tick, which analysis uses as ground truth for camera and body motion.

Copied from perception/zeroshot_baseline/zeroshot_baseline/frames.py (itself a copy of
perception/rfdetr_baseline's) so this probe stays self-contained. Keep the copies in step.
"""

import json
import subprocess
from dataclasses import asdict, dataclass, field
from datetime import datetime
from pathlib import Path

HOSTILE_MOBS = {"creeper", "husk", "skeleton"}
PASSIVE_MOBS = {"cow", "pig", "sheep"}


@dataclass(frozen=True)
class Frame:
    frame_id: str
    source: str  # "eval" or "run"
    path: str
    run: str | None = None
    index: int | None = None  # position within the run's frame sequence
    t_ms: int | None = None  # capture time, epoch ms (run frames only)
    labels: dict = field(default_factory=dict)

    def to_json(self) -> dict:
        return asdict(self)


def repo_root() -> Path:
    """Main checkout root, also when called from a git worktree."""
    common = subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).strip()
    return Path(common).resolve().parent


def worktree_root() -> Path:
    return Path(subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip())


def eval_labels(case: dict) -> dict:
    """Ground-truth labels for one eval case, from its RCON commands and answers."""
    commands = case["provenance"]["commands"]
    summoned = [c.split()[1] for c in commands if c.startswith("summon ")]
    answers = {q["id"]: q.get("acceptable") or q.get("answers") for q in case["questions"]}
    hazard_answer = answers.get("hazard")
    return {
        "category": case["category"],
        "setting": case["setting"],
        "difficulty": case["difficulty"],
        "mobs": summoned,
        "hostile_present": any(m in HOSTILE_MOBS for m in summoned),
        "passive_present": any(m in PASSIVE_MOBS for m in summoned),
        "hazard": hazard_answer[0] if hazard_answer else None,
    }


def eval_frames(root: Path) -> list[Frame]:
    cases = [json.loads(line) for line in (root / "eval/manifest.jsonl").read_text().splitlines()]
    return [Frame(case["id"], "eval", str(root / "eval" / case["image"]), labels=eval_labels(case)) for case in cases]


def _epoch_ms(iso: str) -> int:
    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)


def run_frames(run_dir: Path) -> list[Frame]:
    """Decision frames of one run in capture order, consecutive repeats dropped."""
    frames: list[Frame] = []
    previous_sha = None
    for line in (run_dir / "events.jsonl").read_text().splitlines():
        event = json.loads(line)
        if event["kind"] != "decision-started":
            continue
        observation = event["event"]["observation"]
        sha = observation["image"]["sha256"]
        path = run_dir / "frames" / f"{sha[:16]}.png"
        if sha == previous_sha or not path.exists():
            continue
        previous_sha = sha
        health = observation.get("screen", {}).get("hud", {}).get("health")
        frames.append(
            Frame(
                f"{run_dir.name}/{len(frames):04d}",
                "run",
                str(path),
                run=run_dir.name,
                index=len(frames),
                t_ms=_epoch_ms(observation["capturedAtUtc"]),
                labels={"hud_health": health},
            )
        )
    return frames


def all_run_frames(runs_dir: Path) -> list[Frame]:
    frames: list[Frame] = []
    for run_dir in sorted(runs_dir.iterdir()):
        if (run_dir / "events.jsonl").exists():
            frames.extend(run_frames(run_dir))
    return frames
