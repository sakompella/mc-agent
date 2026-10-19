"""The spatial probe: how well each candidate model judges 3D space in saved Minecraft frames.

    python -m liveeval spatial build [--runs DIR] [--out DIR] [--size N]   freeze a labelled frame set as a manifest
    python -m liveeval spatial ask --model NAME [--out DIR]                ask one model every question, resumably
    python -m liveeval spatial relabel [--out DIR]                         recompute the frozen set's labels after a labeller fix
    python -m liveeval spatial report [--out DIR] [--to FILE]              accuracy, confusions, latency and cost

An offline evaluation. Frames come from logs/runs/*, the pose at each frame's capture from the scorer's server.jsonl, and
the labels from the scene (`liveeval.spatial_labels`). No label ever reaches the agent; the models see only the frame
and the fixed question text.
"""

from __future__ import annotations

import argparse
import bisect
import json
import math
import random
import sys
import threading
from collections import Counter, defaultdict
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from liveeval import spatial_labels as L
from liveeval import spatial_models as M
from liveeval.scene import VERTICAL_FOV, Scene
from liveeval.stats import quantile, wilson

ROOT = Path(__file__).resolve().parent.parent
RUNS_DIR = ROOT / "logs" / "runs"
PROBE_DIR = ROOT / "logs" / "probe" / "spatial-v2"
FOV_BEFORE_IT_WAS_RECORDED = 70  # runs and sets made before the FOV-90 change (ADR-0004) carry no vertical_fov
SET_SIZE = 150
PLAYER = (ROOT / "client/player_name.txt").read_text().strip()
POSE_LAG_S = 0.15  # a server tick, plus the client running a little ahead of the server
MAX_TICK_GAP_S = 0.2  # no server tick this close to the capture: the pose is unknown


@dataclass(frozen=True)
class Choice:
    id: str
    text: str


@dataclass(frozen=True)
class Question:
    id: str
    text: str
    choices: tuple[Choice, ...]
    labeller: L.Labeller

    @property
    def ids(self) -> tuple[str, ...]:
        return tuple(c.id for c in self.choices)


QUESTIONS = (
    Question(
        "hazard_ahead",
        "Walking straight ahead from where you stand, how far is the first drop of 2 or more blocks, or the first lava? One block is one cube.",
        (Choice("within_1", "within 1 block"), Choice("within_2", "more than 1 but within 2 blocks"), Choice("within_4", "more than 2 but within 4 blocks"), Choice("none", "no drop or lava within 4 blocks straight ahead")),
        L.hazard_ahead,
    ),
    Question(
        "gold_direction",
        "Where is the gold block on the screen?",
        (Choice("left", "in the left third of the screen"), Choice("centre", "in the middle third of the screen"), Choice("right", "in the right third of the screen"), Choice("not_in_view", "not visible")),
        L.gold_direction,
    ),
    Question(
        "gold_distance",
        "How far is the centre of the gold block from you? The gold block is 2 by 2 blocks across. One block is one cube.",
        (Choice("touching", "1.5 blocks or less"), Choice("near", "more than 1.5, up to 4 blocks"), Choice("medium", "more than 4, up to 10 blocks"), Choice("far", "more than 10 blocks"), Choice("not_in_view", "the gold block is not visible")),
        L.gold_distance,
    ),
    Question(
        "straight_walk",
        "Could you walk in a straight line to the gold block without meeting a drop, lava or a wall on the way?",
        (Choice("yes", "yes, the straight line is clear"), Choice("no", "no, a drop, lava or a wall is in the way")),
        L.straight_walk,
    ),
    Question(
        "wall_detour",
        "If a wall stands between you and the gold block (the gold may be hidden behind it), which way around the wall is shorter?",
        (Choice("left", "around its left end"), Choice("right", "around its right end"), Choice("no_wall", "no wall is in the way")),
        L.wall_detour,
    ),
)
QUESTION_BY_ID = {q.id: q for q in QUESTIONS}


@dataclass(frozen=True)
class Capture:
    """One saved frame and when it was captured, on the machine clock the scorer's clock offset refers to."""

    run: str
    path: Path
    wall: float


@dataclass(frozen=True)
class Tick:
    wall: float
    view: L.View
    on_ground: bool


def _wall(stamp: str) -> float:
    """ISO time to epoch seconds. The goal-first harness wrote local time without a zone; the machine's zone reads it."""
    return datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()


def _observations(value: Any) -> Iterator[dict[str, Any]]:
    """Every observation record in an event: it carries the frame's hash and the bridge's capture time."""
    if isinstance(value, dict):
        if "capturedAtUtc" in value and isinstance(value.get("image"), dict):
            yield value
        for inner in value.values():
            yield from _observations(inner)
    elif isinstance(value, list):
        for inner in value:
            yield from _observations(inner)


def captures(run_dir: Path) -> list[Capture]:
    """The run's saved frames with a capture time. Async runs log the bridge's capture time in events.jsonl; goal-first runs
    log the request start and the frame's age in calls.jsonl. A frame shown more than once keeps its first capture."""
    found: dict[Path, float] = {}
    frames = run_dir / "frames"
    for line in (run_dir / "events.jsonl").read_text().splitlines():
        for obs in _observations(json.loads(line)) if line.strip() else ():
            if obs.get("screen", {}).get("kind", "game") != "game":
                continue
            path = frames / f"{obs['image']['sha256'][:16]}.png"
            if path.exists():
                found.setdefault(path, _wall(obs["capturedAtUtc"]))
    calls = run_dir / "calls.jsonl"
    for line in calls.read_text().splitlines() if calls.exists() else ():
        call = json.loads(line) if line.strip() else {}
        if isinstance(call.get("frame"), dict) and "started_at" in call and "frame_age_ask_ms" in call:
            path = run_dir / call["frame"]["file"]
            if path.exists():
                found.setdefault(path, _wall(call["started_at"]) - call["frame_age_ask_ms"] / 1000)
    return [Capture(run_dir.name, path, wall) for path, wall in sorted(found.items(), key=lambda item: item[1])]


def server_ticks(run_dir: Path, player: str) -> list[Tick]:
    """The player's per-tick pose from the plugin's log, on the machine clock (the scorer measured the offset)."""
    offset = json.loads((run_dir / "result.json").read_text())["server"]["clock_offset_s"]
    ticks = []
    for line in (run_dir / "server.jsonl").read_text().splitlines():
        e = json.loads(line) if line.strip() else {}
        if e.get("type") == "tick" and e.get("player") == player:
            ticks.append(Tick(e["ms"] / 1000 - offset, L.View(e["x"], e["y"], e["z"], e["yaw"], e["pitch"]), e["on_ground"] and e["health"] > 0))
    return ticks


@dataclass(frozen=True)
class PoseEstimate:
    view: L.View
    step: float  # blocks the player could have been off by
    turn: float  # degrees the camera could have been off by
    steady: bool  # on the ground and alive for the whole window


def pose_at(ticks: list[Tick], wall: float) -> PoseEstimate | None:
    """The tick pose nearest the capture, with the uncertainty the motion in the surrounding window allows. None when no tick is near."""
    times = [t.wall for t in ticks]
    i = bisect.bisect_left(times, wall)
    near = [t for t in ticks[max(0, i - 1) : i + 1] if abs(t.wall - wall) <= MAX_TICK_GAP_S]
    if not near:
        return None
    window = [t for t in ticks[bisect.bisect_left(times, wall - POSE_LAG_S) : bisect.bisect_right(times, wall + POSE_LAG_S)]] or near
    centre = min(near, key=lambda t: abs(t.wall - wall)).view
    step = max(math.dist((t.view.x, t.view.z), (centre.x, centre.z)) for t in window)
    turn = max(max(abs((t.view.yaw - centre.yaw + 180) % 360 - 180), abs(t.view.pitch - centre.pitch)) for t in window)
    return PoseEstimate(centre, 0.1 + step, 2.0 + turn, all(t.on_ground for t in window))


def label_frame(scene: Scene, pose: PoseEstimate) -> dict[str, str | None]:
    if not pose.steady:
        return {q.id: None for q in QUESTIONS}
    return {q.id: L.stable_label(q.labeller, scene, pose.view, pose.step, pose.turn) for q in QUESTIONS}


@dataclass(frozen=True)
class Item:
    """One labelled frame. `labels` holds a label for every question that could be labelled reliably, and no other."""

    id: str
    run: str
    frame: str
    family: str
    seed: int
    captured_wall: float
    view: dict
    pose_step: float
    pose_turn: float
    labels: dict[str, str]


def run_scene(run_dir: Path) -> Scene | None:
    """The run's scene, rebuilt from its family and seed. None when the generator no longer gives the digest the run recorded."""
    result = json.loads((run_dir / "result.json").read_text())
    scene = Scene.from_seed(result["family"], result["seed"])
    return scene if scene.digest == result["scene_digest"] else None


def label_runs(runs_dir: Path, player: str) -> tuple[list[Item], Counter]:
    """Every labelled frame of every scored run, and a count of why the rest were skipped."""
    items, skipped = [], Counter()
    for run_dir in sorted(p for p in runs_dir.iterdir() if (p / "result.json").exists() and (p / "server.jsonl").exists()):
        if json.loads((run_dir / "result.json").read_text()).get("vertical_fov", FOV_BEFORE_IT_WAS_RECORDED) != VERTICAL_FOV:
            skipped["run: captured at another FOV"] += 1
            continue
        scene = run_scene(run_dir)
        if scene is None:
            skipped["run: scene digest changed"] += 1
            continue
        ticks = server_ticks(run_dir, player)
        for capture in captures(run_dir):
            pose = pose_at(ticks, capture.wall)
            if pose is None:
                skipped["frame: no server tick near the capture"] += 1
                continue
            labels = {k: v for k, v in label_frame(scene, pose).items() if v is not None}
            if not labels:
                skipped["frame: no stable label"] += 1
                continue
            frame = str(capture.path.relative_to(runs_dir))
            items.append(Item(frame, run_dir.name, frame, scene.family, scene.seed, round(capture.wall, 3), asdict(pose.view), round(pose.step, 3), round(pose.turn, 2), labels))
    return items, skipped


CELL_TARGET = 18  # frames wanted per question and label before the rest of the set is filled by family
MAX_PER_RUN = 10
SAME_VIEW_BLOCKS = 0.5
SAME_VIEW_DEGREES = 10


def same_view(a: Item, b: Item) -> bool:
    va, vb = a.view, b.view
    turned = abs((va["yaw"] - vb["yaw"] + 180) % 360 - 180)
    return math.dist((va["x"], va["z"]), (vb["x"], vb["z"])) < SAME_VIEW_BLOCKS and turned < SAME_VIEW_DEGREES and abs(va["pitch"] - vb["pitch"]) < SAME_VIEW_DEGREES


def select(items: list[Item], size: int = SET_SIZE, seed: int = 0) -> list[Item]:
    """A balanced set: rare labels first, up to CELL_TARGET frames for every question and label, then filled up to `size` taking
    the least represented family each time. No near-duplicates: at most one frame per run and second, none from the same
    run at nearly the same pose (a stuck player sends the same view for many seconds), and at most MAX_PER_RUN per run."""
    rng = random.Random(seed)
    pool = sorted(items, key=lambda i: i.id)
    rng.shuffle(pool)
    chosen: list[Item] = []
    seconds: set[tuple[str, int]] = set()
    cells: Counter = Counter()
    families: Counter = Counter()
    runs: Counter = Counter()

    def take(item: Item) -> None:
        chosen.append(item)
        runs[item.run] += 1
        seconds.add((item.run, math.floor(item.captured_wall)))
        cells.update(item.labels.items())
        families[item.family] += 1

    def free(item: Item) -> bool:
        return (item.run, math.floor(item.captured_wall)) not in seconds and runs[item.run] < MAX_PER_RUN and not any(i.run == item.run and same_view(i, item) for i in chosen)

    available = Counter(cell for i in pool for cell in i.labels.items())
    for cell in sorted(available, key=lambda c: (available[c], c)):
        for item in [i for i in pool if cell in i.labels.items()]:
            if cells[cell] >= CELL_TARGET or len(chosen) >= size:
                break
            if free(item):
                take(item)
    while len(chosen) < size:
        candidates = [i for i in pool if free(i)]
        if not candidates:
            break
        least = min({i.family for i in candidates}, key=lambda f: (families[f], f))
        take(next(i for i in candidates if i.family == least))
    return sorted(chosen, key=lambda i: i.id)


LABEL_METHOD = {
    "pose": "The server tick nearest the capture (plugin log, 20 per second) on the machine clock via the scorer's clock offset. Async runs: capture time is the bridge's capturedAtUtc. Goal-first runs: request start minus frame_age_ask_ms. Frames off the ground, dead, or in a non-game screen are dropped.",
    "stability": "Each label is recomputed with the position nudged by pose_step blocks and yaw and pitch by pose_turn degrees (0.1 block and 2 degrees plus the motion within 0.15 s of the capture); any disagreement drops the label.",
    "camera": f"Eye 1.62 above the feet, vertical FOV {VERTICAL_FOV} degrees, 16:9.",
    "hazard_ahead": "First lava, pit or off-platform cell met by the body (centre and 0.3 to each side) walking along the horizontal facing; bins at 1, 2 and 4 blocks. Only on the scene's ground level, and dropped when the walk leaves the arena box before a hazard (outside it is real terrain, such as the water past the box edge).",
    "gold_direction": "Gold centre projected on screen, thirds of the width; not_in_view when no point of the gold's faces is on screen and in line of sight (walls and the platform occlude). Dropped when partly visible or within 0.08 of a third or the screen edge.",
    "gold_distance": "Horizontal distance from the feet to the gold's centre, bins at 1.5, 4 and 10; not_in_view as above.",
    "bin_edges": "hazard_ahead and gold_distance give no label within 10% of a bin edge.",
    "straight_walk": "Only while the gold is in view and on the ground: the straight segment to where the body first touches the gold is yes when it stays 0.6 blocks from every hazard and wall cell, no when it comes within 0.3, else dropped.",
    "wall_detour": "Wall grown by 0.3 blocks; no_wall when the straight line to the gold misses it. Otherwise shortest corner-to-corner walk round each side of that line; dropped unless the wall crossing is on screen, the gold is within 60 degrees of the view, and one side is shorter by 1.5 blocks.",
}


def build(runs_dir: Path, out: Path, size: int, player: str) -> dict:
    """Label every frame, choose the set and freeze it. Refuses to overwrite a manifest that answers already refer to."""
    manifest_path = out / "manifest.json"
    if manifest_path.exists() and any((out / "answers").glob("*.jsonl")):
        raise SystemExit(f"{manifest_path} is frozen: answers exist for it")
    items, skipped = label_runs(runs_dir, player)
    chosen = select(items, size)
    manifest = {
        "version": "spatial-v2",
        "vertical_fov": VERTICAL_FOV,
        "runs_dir": str(runs_dir),
        "built": datetime.now().astimezone().isoformat(timespec="seconds"),
        "labelled_frames": len(items),
        "skipped": dict(skipped),
        "method": LABEL_METHOD,
        "questions": [{"id": q.id, "text": q.text, "choices": [asdict(c) for c in q.choices]} for q in QUESTIONS],
        "items": [asdict(i) for i in chosen],
    }
    out.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=1))
    return manifest


DECIDER_BUDGET_USD = 0.10  # the whole probe, every Decider call together
CONCURRENCY = 4


def asked_questions() -> list[M.AskedQuestion]:
    return [M.AskedQuestion(q.id, q.text, tuple((c.id, c.text) for c in q.choices)) for q in QUESTIONS]


def load_manifest(out: Path) -> dict:
    return json.loads((out / "manifest.json").read_text())


def load_answers(path: Path) -> dict[str, dict]:
    """Answer rows by item id. A line cut short by a crash is ignored, so that item is asked again."""
    rows = {}
    for line in path.read_text().splitlines() if path.exists() else ():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        rows[row["item"]] = row
    return rows


def ask(out: Path, model_name: str, concurrency: int = CONCURRENCY, limit: int | None = None) -> None:
    """Ask one model about every frame in the manifest, appending a row per frame. Rerunning skips frames already answered."""
    model = M.MODELS[model_name]
    manifest, questions = load_manifest(out), asked_questions()
    runs_dir = Path(manifest["runs_dir"])
    path = out / "answers" / f"{model_name}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    done = load_answers(path)
    todo = [i for i in manifest["items"] if i["id"] not in done or done[i["id"]].get("error")][:limit]
    spent = sum(r.get("cost_usd") or 0 for r in done.values())
    lock = threading.Lock()

    def one(item: dict) -> None:
        nonlocal spent
        if isinstance(model, M.Decider):
            with lock:
                if spent >= DECIDER_BUDGET_USD:
                    return
        try:
            reply = model.ask((runs_dir / item["frame"]).read_bytes(), questions)
            row = {"item": item["id"], "model": model_name, **asdict(reply), "error": None}
        except M.CallFailed as error:
            row = {"item": item["id"], "model": model_name, "answers": {}, "latency_ms": None, "cost_usd": None, "error": str(error)}
        with lock:
            spent += row.get("cost_usd") or 0
            with path.open("a") as f:
                f.write(json.dumps(row) + "\n")

    with ThreadPoolExecutor(concurrency) as pool:
        list(pool.map(one, todo))
    rows = load_answers(path)
    errors = sum(bool(r.get("error")) for r in rows.values())
    print(f"{model_name}: {len(rows)} rows, {errors} errors, ${spent:.5f}", file=sys.stderr)


def relabel(out: Path) -> dict:
    """Recompute the labels of a frozen set with the current labeller, keeping its frames. The answers do not depend on the
    labels, so they stay valid; the previous manifest is kept next to it."""
    path = out / "manifest.json"
    manifest = load_manifest(out)
    if manifest.get("vertical_fov", FOV_BEFORE_IT_WAS_RECORDED) != VERTICAL_FOV:
        raise SystemExit(f"{path} was captured at another FOV; the current labeller would mislabel it")
    previous = out / f"manifest.before-relabel-{datetime.now():%Y%m%d-%H%M%S}.json"
    previous.write_text(path.read_text())
    changed = 0
    for item in manifest["items"]:
        pose = PoseEstimate(L.View(**item["view"]), item["pose_step"], item["pose_turn"], steady=True)
        labels = {k: v for k, v in label_frame(Scene.from_seed(item["family"], item["seed"]), pose).items() if v is not None}
        changed += labels != item["labels"]
        item["labels"] = labels
    manifest["method"] = LABEL_METHOD
    manifest.setdefault("relabelled", []).append({"at": datetime.now().astimezone().isoformat(timespec="seconds"), "changed_items": changed, "previous": previous.name})
    path.write_text(json.dumps(manifest, indent=1))
    return {"changed_items": changed, "previous": previous.name}


def model_rows(out: Path) -> dict[str, dict[str, dict]]:
    return {p.stem: load_answers(p) for p in sorted((out / "answers").glob("*.jsonl"))}


@dataclass(frozen=True)
class Row:
    """A line of the report: a question over some of the frames, its labels optionally merged into coarser ones."""

    name: str
    question: str
    families: frozenset[str] | None = None  # None: every family
    merge: tuple[tuple[str, str], ...] = ()  # (label, merged label)

    def label(self, value: str) -> str:
        return dict(self.merge).get(value, value)


NEAR_HAZARD = (("within_1", "within_2"), ("within_4", "clear"), ("none", "clear"))
ROWS = (
    *(Row(q.id, q.id) for q in QUESTIONS),
    Row("hazard_within_2 (merged)", "hazard_ahead", merge=NEAR_HAZARD),
    Row("wall_detour (wall layouts)", "wall_detour", frozenset({"wall"})),
)


def score(manifest: dict, rows: dict[str, dict], row: Row) -> list[tuple[str, str]]:
    """(truth, answer) pairs for a report row. A missing or invalid answer is "invalid", which counts as wrong."""
    return [
        (row.label(item["labels"][row.question]), row.label((rows.get(item["id"], {}).get("answers") or {}).get(row.question) or "invalid"))
        for item in manifest["items"]
        if row.question in item["labels"] and (row.families is None or item["family"] in row.families)
    ]


def balanced_accuracy(pairs: list[tuple[str, str]]) -> float:
    by_truth = defaultdict(list)
    for truth, answer in pairs:
        by_truth[truth].append(truth == answer)
    return sum(sum(v) / len(v) for v in by_truth.values()) / len(by_truth) if by_truth else math.nan


def _pct(x: float) -> str:
    return f"{100 * x:.0f}%"


def report(out: Path) -> str:
    manifest, models = load_manifest(out), model_rows(out)
    lines = [f"Set: {len(manifest['items'])} frames from {len({i['run'] for i in manifest['items']})} runs (`{out / 'manifest.json'}`).", ""]
    lines += ["| Question | n | labels | chance (uniform / majority) | " + " | ".join(models) + " |", "|---|---:|---|---|" + "---|" * len(models)]
    pairs = {(name, row.name): score(manifest, rows, row) for name, rows in models.items() for row in ROWS}
    for row in ROWS:
        truths = Counter(t for t, _ in score(manifest, {}, row))
        n = sum(truths.values())
        cells = []
        for name in models:
            p = pairs[name, row.name]
            correct = sum(t == a for t, a in p)
            lo, hi = wilson(correct, n)
            cells.append(f"{_pct(correct / n)} [{_pct(lo)}, {_pct(hi)}], bal {_pct(balanced_accuracy(p))}")
        labels = ", ".join(f"{k} {v}" for k, v in truths.most_common())
        lines.append(f"| {row.name} | {n} | {labels} | {_pct(1 / len(truths))} / {_pct(truths.most_common(1)[0][1] / n)} | " + " | ".join(cells) + " |")
    lines += ["", "Cells: accuracy [Wilson 95%], then balanced accuracy (mean recall over the true labels). Uniform chance is over the labels present.", "", "Most common confusions (truth -> answer, count):", ""]
    for name in models:
        parts = []
        for row in ROWS[: len(QUESTIONS)]:
            wrong = Counter((t, a) for t, a in pairs[name, row.name] if t != a).most_common(2)
            parts.append(f"{row.name}: " + (", ".join(f"{t}->{a} {c}" for (t, a), c in wrong) or "none"))
        lines.append(f"- {name}: " + "; ".join(parts))
    lines += ["", "| Model | calls | errors | invalid answers | median latency (s) | p90 latency (s) | cost (USD) |", "|---|---:|---:|---:|---:|---:|---|"]
    for name, rows in models.items():
        latencies = [r["latency_ms"] / 1000 for r in rows.values() if r.get("latency_ms") is not None]
        costs = [r["cost_usd"] for r in rows.values() if r.get("cost_usd") is not None]
        invalid = sum(v is None for r in rows.values() for v in (r.get("answers") or {}).values())
        cost = "no list price" if not costs else f"{sum(costs):.4f}" + ("" if name == "decider" else "")
        lines.append(f"| {name} | {len(rows)} | {sum(bool(r.get('error')) for r in rows.values())} | {invalid} | {quantile(latencies, 0.5):.2f} | {quantile(latencies, 0.9):.2f} | {cost} |")
    return "\n".join(lines) + "\n"


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m liveeval spatial")
    sub = parser.add_subparsers(dest="command", required=True)
    b = sub.add_parser("build", help="label the frames and freeze the set")
    b.add_argument("--runs", type=Path, default=RUNS_DIR)
    b.add_argument("--size", type=int, default=SET_SIZE)
    a = sub.add_parser("ask", help="ask one model every question")
    a.add_argument("--model", required=True, choices=sorted(M.MODELS))
    a.add_argument("--concurrency", type=int, default=CONCURRENCY)
    a.add_argument("--limit", type=int, help="ask at most this many frames, for a smoke test")
    sub.add_parser("relabel", help="recompute the frozen set's labels with the current labeller")
    r = sub.add_parser("report", help="print the results table")
    r.add_argument("--to", type=Path, help="also write the report to this file")
    for p in sub.choices.values():
        p.add_argument("--out", type=Path, default=PROBE_DIR)
    args = parser.parse_args(argv)
    if args.command == "build":
        manifest = build(args.runs, args.out, args.size, PLAYER)
        print(json.dumps({"labelled_frames": manifest["labelled_frames"], "chosen": len(manifest["items"]), "skipped": manifest["skipped"]}))
    elif args.command == "relabel":
        print(json.dumps(relabel(args.out)))
    elif args.command == "ask":
        ask(args.out, args.model, args.concurrency, args.limit)
    else:
        text = report(args.out)
        if args.to:
            args.to.write_text(text)
        print(text)
