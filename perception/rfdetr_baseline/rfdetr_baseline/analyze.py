"""Analyse detector output: latency, classes, mob hits, gating, stability, change signal.

    uv run python -m rfdetr_baseline.analyze <run dir> [--detector rfdetr-nano-mps ...]

Reads <dir>/frames.jsonl and <dir>/<detector>.jsonl, writes <dir>/analysis.json
(<dir>/analysis_hudmask.json with --mask-hud, which drops detections centred on the
static hotbar, hand and crosshair overlay). Any detector that writes the same JSONL rows (frame_id,
detector, latency_ms, detections with name/conf/box) can be analysed the same way.

Detections are class-aware NMS-deduplicated (IoU 0.7) before counting, because
the DETR head emits near-duplicate boxes at low confidence. Raw counts are
reported separately.
"""

import argparse
import json
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
from PIL import Image

from rfdetr_baseline.frames import repo_root

THRESHOLDS = (0.1, 0.3, 0.5)
ANIMAL_OR_PERSON = {
    "person",
    "bird",
    "cat",
    "dog",
    "horse",
    "sheep",
    "cow",
    "elephant",
    "bear",
    "zebra",
    "giraffe",
}
TURN_DEG = 15.0
MOVE_BLOCKS = 0.5


# Static overlay in every 640x360 frame: hotbar with health/hunger rows, and the held-item hand.
HUD_REGIONS = ((175.0, 295.0, 460.0, 360.0), (440.0, 250.0, 640.0, 360.0))


CROSSHAIR = (320.0, 180.0)
CROSSHAIR_BOX_MAX = 30.0
CROSSHAIR_CENTRE_TOLERANCE = 14.0


def in_hud(box: list[float]) -> bool:
    """True for boxes on the hotbar, the hand, or a crosshair-sized box at screen centre."""
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    on_crosshair = (
        box[2] - box[0] < CROSSHAIR_BOX_MAX
        and box[3] - box[1] < CROSSHAIR_BOX_MAX
        and abs(cx - CROSSHAIR[0]) < CROSSHAIR_CENTRE_TOLERANCE
        and abs(cy - CROSSHAIR[1]) < CROSSHAIR_CENTRE_TOLERANCE
    )
    return on_crosshair or any(x0 <= cx <= x1 and y0 <= cy <= y1 for x0, y0, x1, y1 in HUD_REGIONS)


def iou(a: list[float], b: list[float]) -> float:
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def dedupe(dets: list[dict], overlap: float = 0.7) -> list[dict]:
    kept: list[dict] = []
    for det in sorted(dets, key=lambda d: -d["conf"]):
        if all(k["name"] != det["name"] or iou(k["box"], det["box"]) < overlap for k in kept):
            kept.append(det)
    return kept


def above(dets: list[dict], threshold: float) -> list[dict]:
    return [d for d in dets if d["conf"] >= threshold]


def auroc(scores: np.ndarray, positive: np.ndarray) -> float:
    """P(score of a random positive > score of a random negative), ties half."""
    pos, neg = scores[positive], scores[~positive]
    if len(pos) == 0 or len(neg) == 0:
        return float("nan")
    ranks = rank(scores)
    return float((ranks[positive].sum() - len(pos) * (len(pos) + 1) / 2) / (len(pos) * len(neg)))


def auroc_se(area: float, n_pos: int, n_neg: int) -> float:
    """Hanley-McNeil standard error of an AUROC estimate."""
    q1, q2 = area / (2 - area), 2 * area**2 / (1 + area)
    variance = (area * (1 - area) + (n_pos - 1) * (q1 - area**2) + (n_neg - 1) * (q2 - area**2)) / (n_pos * n_neg)
    return float(np.sqrt(max(variance, 0.0)))


def rank(values: np.ndarray) -> np.ndarray:
    order = np.argsort(values, kind="mergesort")
    ranks = np.empty(len(values))
    ranks[order] = np.arange(1, len(values) + 1)
    for v in np.unique(values):
        tie = values == v
        if tie.sum() > 1:
            ranks[tie] = ranks[tie].mean()
    return ranks


def spearman(a: np.ndarray, b: np.ndarray) -> float:
    if len(a) < 3 or np.std(a) == 0 or np.std(b) == 0:
        return float("nan")
    return float(np.corrcoef(rank(a), rank(b))[0, 1])


def percentile_summary(latencies: list[float]) -> dict:
    arr = np.array(latencies)
    return {
        "n": len(arr),
        "p50_ms": round(float(np.percentile(arr, 50)), 1),
        "p95_ms": round(float(np.percentile(arr, 95)), 1),
        "mean_ms": round(float(arr.mean()), 1),
        "fps_from_mean": round(1000 / float(arr.mean()), 1),
    }


def load_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text().splitlines()]


def prf(flag: np.ndarray, positive: np.ndarray) -> dict:
    tp = int((flag & positive).sum())
    fp = int((flag & ~positive).sum())
    fn = int((~flag & positive).sum())
    return {
        "flagged": int(flag.sum()),
        "precision": round(tp / (tp + fp), 3) if tp + fp else None,
        "recall": round(tp / (tp + fn), 3) if tp + fn else None,
        "prevalence": round(float(positive.mean()), 3),
    }


def match_count(a: list[dict], b: list[dict], min_iou: float = 0.5) -> int:
    used: set[int] = set()
    matched = 0
    for da in a:
        best, best_iou = None, min_iou
        for j, db in enumerate(b):
            if j in used or db["name"] != da["name"]:
                continue
            overlap = iou(da["box"], db["box"])
            if overlap >= best_iou:
                best, best_iou = j, overlap
        if best is not None:
            used.add(best)
            matched += 1
    return matched


def churn(a: list[dict], b: list[dict]) -> dict:
    """Distances between two detection sets: 0 = identical, 1 = nothing in common."""
    m = match_count(a, b)
    total = len(a) + len(b)
    names_a, names_b = {d["name"] for d in a}, {d["name"] for d in b}
    union = names_a | names_b
    return {
        "box_churn": 1 - 2 * m / total if total else 0.0,
        "class_churn": 1 - len(names_a & names_b) / len(union) if union else 0.0,
        "count_delta": abs(len(a) - len(b)),
        "both_empty": total == 0,
    }


class RunTruth:
    """Player state per server tick for one run, for ground-truth motion and events."""

    def __init__(self, run_dir: Path):
        rows = [json.loads(line) for line in (run_dir / "server.jsonl").read_text().splitlines()]
        ticks = [r for r in rows if r["type"] == "tick"]
        self.ms = np.array([r["ms"] for r in ticks])
        self.pose = np.array([[r["x"], r["y"], r["z"], r["yaw"], r["pitch"]] for r in ticks])
        self.wet = np.array([bool(r["in_water"]) or bool(r["in_lava"]) for r in ticks])
        self.damage_ms = np.array([r["ms"] for r in rows if r["type"] == "damage"])

    def at(self, t_ms: int) -> int:
        return int(np.clip(np.searchsorted(self.ms, t_ms), 0, len(self.ms) - 1))

    def between(self, t0: int, t1: int) -> dict:
        i, j = self.at(t0), self.at(t1)
        dyaw = (self.pose[j, 3] - self.pose[i, 3] + 180) % 360 - 180
        return {
            "turn_deg": abs(float(dyaw)),
            "pitch_deg": abs(float(self.pose[j, 4] - self.pose[i, 4])),
            "move_blocks": float(np.linalg.norm(self.pose[j, :3] - self.pose[i, :3])),
            "damage": int(((self.damage_ms > t0) & (self.damage_ms <= t1)).sum()),
            "wet_change": bool(self.wet[i] != self.wet[j]),
        }


def thumbnail(path: str) -> np.ndarray:
    small = Image.open(path).convert("L").resize((64, 36), Image.Resampling.BILINEAR)
    return np.asarray(small, dtype=np.float32)


class Analysis:
    def __init__(self, out_dir: Path, detectors: list[str], mask_hud: bool = False):
        self.dir = out_dir
        self.mask_hud = mask_hud
        self.frames = {f["frame_id"]: f for f in load_jsonl(out_dir / "frames.jsonl")}
        self.det = {name: {r["frame_id"]: r for r in load_jsonl(out_dir / f"{name}.jsonl")} for name in detectors}
        self.truth: dict[str, RunTruth | None] = {}
        self.pixels: dict[str, np.ndarray] = {}

    def eval_ids(self) -> list[str]:
        return [i for i, f in self.frames.items() if f["source"] == "eval"]

    def sequences(self) -> dict[str, list[dict]]:
        runs: dict[str, list[dict]] = defaultdict(list)
        for f in self.frames.values():
            if f["source"] == "run":
                runs[f["run"]].append(f)
        return {k: sorted(v, key=lambda f: f["index"]) for k, v in runs.items()}

    def dets(self, name: str, frame_id: str, threshold: float) -> list[dict]:
        found = dedupe(self.det[name][frame_id]["detections"])
        if self.mask_hud:
            found = [d for d in found if not in_hud(d["box"])]
        return above(found, threshold)

    def latency(self, name: str) -> dict:
        rows = self.det[name].values()
        return percentile_summary([r["latency_ms"] for r in rows])

    def class_table(self, name: str) -> dict:
        out = {}
        for source in ("eval", "run"):
            ids = [i for i, f in self.frames.items() if f["source"] == source]
            for t in THRESHOLDS:
                counts: Counter = Counter()
                per_frame = []
                raw = []
                for i in ids:
                    d = self.dets(name, i, t)
                    counts.update(x["name"] for x in d)
                    per_frame.append(len(d))
                    raw.append(
                        len(
                            above(
                                [
                                    d
                                    for d in self.det[name][i]["detections"]
                                    if not (self.mask_hud and in_hud(d["box"]))
                                ],
                                t,
                            )
                        )
                    )
                out[f"{source}@{t}"] = {
                    "frames": len(ids),
                    "frames_with_any": int(sum(c > 0 for c in per_frame)),
                    "mean_dets_dedup": round(float(np.mean(per_frame)), 2),
                    "mean_dets_raw": round(float(np.mean(raw)), 2),
                    "top_classes": counts.most_common(12),
                }
        return out

    def mob_hits(self, name: str) -> dict:
        by_mob: dict[str, list[str]] = defaultdict(list)
        for i in self.eval_ids():
            mobs = self.frames[i]["labels"]["mobs"]
            if len(mobs) == 1:
                by_mob[mobs[0]].append(i)
        table = {}
        for mob, ids in sorted(by_mob.items()):
            row = {"frames": len(ids)}
            for t in (0.1, 0.5):
                counts: Counter = Counter()
                frames_with: Counter = Counter()
                for i in ids:
                    d = self.dets(name, i, t)
                    counts.update(x["name"] for x in d)
                    frames_with.update({x["name"] for x in d})
                row[f"@{t}_frames_with_class"] = frames_with.most_common(6)
            table[mob] = row
        free = [i for i in self.eval_ids() if not self.frames[i]["labels"]["mobs"]]
        false_pos = {}
        for t in THRESHOLDS:
            flagged = [i for i in free if any(d["name"] in ANIMAL_OR_PERSON for d in self.dets(name, i, t))]
            names: Counter = Counter(
                d["name"] for i in free for d in self.dets(name, i, t) if d["name"] in ANIMAL_OR_PERSON
            )
            false_pos[f"@{t}"] = {
                "mob_free_frames": len(free),
                "with_animal_or_person": len(flagged),
                "classes": names.most_common(6),
            }
        return {"by_mob": table, "mob_free_false_positives": false_pos}

    def class_rates_by_scene(self, name: str, threshold: float = 0.3, top: int = 10) -> dict:
        """Share of frames per eval scene group in which each common class fires."""

        def group(labels: dict) -> str:
            if labels["hazard"]:
                return f"hazard:{labels['hazard']}"
            if labels["hostile_present"]:
                return "hostile mob"
            return "passive mob" if labels["passive_present"] else f"no mob or hazard: {labels['category']}"

        groups: dict[str, list[str]] = defaultdict(list)
        for i in self.eval_ids():
            groups[group(self.frames[i]["labels"])].append(i)
        overall: Counter = Counter()
        fired = {g: [{d["name"] for d in self.dets(name, i, threshold)} for i in ids] for g, ids in groups.items()}
        for sets in fired.values():
            for names in sets:
                overall.update(names)
        classes = [c for c, _ in overall.most_common(top)]
        return {
            "classes": classes,
            "groups": {
                g: {"frames": len(sets), **{c: round(sum(c in n for n in sets) / len(sets), 2) for c in classes}}
                for g, sets in sorted(fired.items())
            },
        }

    def gating_scores(self, name: str, i: str, t: float) -> dict:
        d = self.dets(name, i, t)
        return {
            "any": float(len(d) > 0),
            "count": float(len(d)),
            "max_conf": max((x["conf"] for x in d), default=0.0),
            "animal_or_person": float(any(x["name"] in ANIMAL_OR_PERSON for x in d)),
        }

    def gating(self, name: str) -> dict:
        ids = self.eval_ids()
        labels = {i: self.frames[i]["labels"] for i in ids}
        targets = {
            "hostile_mob": np.array([labels[i]["hostile_present"] for i in ids]),
            "any_mob": np.array([bool(labels[i]["mobs"]) for i in ids]),
            "hazard_frame": np.array([labels[i]["hazard"] is not None for i in ids]),
            "hazard_lava_or_water": np.array([labels[i]["hazard"] in ("lava", "water") for i in ids]),
            "hostile_vs_passive_mob": None,
            "hostile_vs_passive_perception_only": None,
        }
        out: dict = {}
        for target, positive in targets.items():
            if positive is None:
                mob_ids = [
                    i
                    for i in ids
                    if labels[i]["mobs"]
                    and (target == "hostile_vs_passive_mob" or labels[i]["category"] == "perception")
                ]
                pos = np.array([labels[i]["hostile_present"] for i in mob_ids])
                rows = {}
                for t in (0.1, 0.5):
                    s = [self.gating_scores(name, i, t) for i in mob_ids]
                    rows[f"@{t}"] = {k: round(auroc(np.array([x[k] for x in s]), pos), 3) for k in s[0]}
                out[target] = {"n_pos": int(pos.sum()), "n_neg": int((~pos).sum()), "auroc": rows}
                continue
            rows = {}
            for t in THRESHOLDS:
                s = [self.gating_scores(name, i, t) for i in ids]
                rows[f"@{t}"] = {
                    "auroc": {k: round(auroc(np.array([x[k] for x in s]), positive), 3) for k in s[0] if k != "any"},
                    "any_detection": prf(np.array([x["any"] > 0 for x in s]), positive),
                    "animal_or_person": prf(np.array([x["animal_or_person"] > 0 for x in s]), positive),
                }
            n_pos, n_neg = int(positive.sum()), int((~positive).sum())
            out[target] = {
                "n_pos": n_pos,
                "n_neg": n_neg,
                "auroc_se_near_0.5": round(auroc_se(0.5, n_pos, n_neg), 3),
                **rows,
            }
        return out

    def run_truth(self, run: str) -> RunTruth | None:
        if run not in self.truth:
            run_dir = repo_root() / "logs/runs" / run
            self.truth[run] = RunTruth(run_dir) if (run_dir / "server.jsonl").exists() else None
        return self.truth[run]

    def thumb(self, frame: dict) -> np.ndarray:
        if frame["frame_id"] not in self.pixels:
            self.pixels[frame["frame_id"]] = thumbnail(frame["path"])
        return self.pixels[frame["frame_id"]]

    def pair_table(self, name: str, threshold: float, rng: np.random.Generator) -> list[dict]:
        rows = []
        for run, seq in self.sequences().items():
            truth = self.run_truth(run)
            for a, b in zip(seq, seq[1:]):
                row = {
                    "run": run,
                    "dt_s": (b["t_ms"] - a["t_ms"]) / 1000,
                    "pixel_diff": float(np.abs(self.thumb(a) - self.thumb(b)).mean()),
                    **churn(self.dets(name, a["frame_id"], threshold), self.dets(name, b["frame_id"], threshold)),
                }
                if truth:
                    row.update(truth.between(a["t_ms"], b["t_ms"]))
                rows.append(row)
        return rows

    def chance_pairs(self, name: str, threshold: float, rng: np.random.Generator) -> list[dict]:
        rows = []
        for seq in self.sequences().values():
            if len(seq) < 6:
                continue
            for k, a in enumerate(seq):
                far = [b for j, b in enumerate(seq) if abs(j - k) > 2]
                b = far[int(rng.integers(len(far)))]
                rows.append(churn(self.dets(name, a["frame_id"], threshold), self.dets(name, b["frame_id"], threshold)))
        return rows

    def stability(self, name: str) -> dict:
        rng = np.random.default_rng(0)
        out = {}
        for t in THRESHOLDS:
            pairs = self.pair_table(name, t, rng)
            usable = [p for p in pairs if not p["both_empty"]]
            chance = [p for p in self.chance_pairs(name, t, rng) if not p["both_empty"]]
            still = [p for p in usable if p.get("turn_deg", 99) < 3 and p.get("move_blocks", 99) < 0.2]
            out[f"@{t}"] = {
                "pairs": len(pairs),
                "pairs_both_empty": len(pairs) - len(usable),
                "dt_s_median": round(float(np.median([p["dt_s"] for p in pairs])), 2),
                "box_churn_mean": round(float(np.mean([p["box_churn"] for p in usable])), 3),
                "class_churn_mean": round(float(np.mean([p["class_churn"] for p in usable])), 3),
                "chance_box_churn_mean": round(float(np.mean([p["box_churn"] for p in chance])), 3),
                "chance_class_churn_mean": round(float(np.mean([p["class_churn"] for p in chance])), 3),
                "still_pairs": len(still),
                "still_box_churn_mean": round(float(np.mean([p["box_churn"] for p in still])), 3) if still else None,
                "still_class_churn_mean": round(float(np.mean([p["class_churn"] for p in still])), 3)
                if still
                else None,
            }
        return out

    def change_signal(self, name: str) -> dict:
        rng = np.random.default_rng(0)
        out = {}
        for t in THRESHOLDS:
            pairs = [p for p in self.pair_table(name, t, rng) if "turn_deg" in p]
            events = {
                f"turn>={TURN_DEG:g}deg": np.array([p["turn_deg"] >= TURN_DEG for p in pairs]),
                f"move>={MOVE_BLOCKS:g}block": np.array([p["move_blocks"] >= MOVE_BLOCKS for p in pairs]),
                "damage": np.array([p["damage"] > 0 for p in pairs]),
                "water_or_lava_change": np.array([p["wet_change"] for p in pairs]),
            }
            signals = {
                k: np.array([p[k] for p in pairs])
                for k in ("box_churn", "class_churn", "count_delta", "pixel_diff", "dt_s")
            }
            table = {}
            for event, positive in events.items():
                table[event] = {
                    "n_pos": int(positive.sum()),
                    "n_pairs": len(pairs),
                    "auroc": {k: round(auroc(v, positive), 3) for k, v in signals.items()},
                }
            out[f"@{t}"] = {
                "events": table,
                "spearman_with_turn_deg": {
                    k: round(spearman(v, np.array([p["turn_deg"] for p in pairs])), 3) for k, v in signals.items()
                },
                "spearman_with_move_blocks": {
                    k: round(spearman(v, np.array([p["move_blocks"] for p in pairs])), 3) for k, v in signals.items()
                },
                "spearman_churn_vs_pixel": round(spearman(signals["box_churn"], signals["pixel_diff"]), 3),
            }
        return out

    def agreement(self, a: str, b: str, threshold: float = 0.5) -> dict:
        rows = [churn(self.dets(a, i, threshold), self.dets(b, i, threshold)) for i in self.frames]
        usable = [r for r in rows if not r["both_empty"]]
        return {
            "frames": len(rows),
            "both_empty": len(rows) - len(usable),
            "box_churn_mean": round(float(np.mean([r["box_churn"] for r in usable])), 3) if usable else None,
            "class_churn_mean": round(float(np.mean([r["class_churn"] for r in usable])), 3) if usable else None,
        }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--detector", nargs="*")
    parser.add_argument("--mask-hud", action="store_true", help="drop detections centred on the hotbar or the hand")
    args = parser.parse_args()
    detectors = args.detector or sorted(p.name[: -len(".jsonl")] for p in args.out_dir.glob("rfdetr-*.jsonl"))
    analysis = Analysis(args.out_dir, detectors, args.mask_hud)
    result: dict = {"detectors": detectors, "agreement": {}}
    for name in detectors:
        result[name] = {
            "latency": analysis.latency(name),
            "classes": analysis.class_table(name),
            "mobs": analysis.mob_hits(name),
            "scene_class_rates": analysis.class_rates_by_scene(name),
            "gating": analysis.gating(name),
            "stability": analysis.stability(name),
            "change_signal": analysis.change_signal(name),
        }
    for i, a in enumerate(detectors):
        for b in detectors[i + 1 :]:
            result["agreement"][f"{a} vs {b}"] = analysis.agreement(a, b)
    suffix = "_hudmask" if args.mask_hud else ""
    (args.out_dir / f"analysis{suffix}.json").write_text(json.dumps(result, indent=1))


if __name__ == "__main__":
    main()
