"""SAM 3.1 specific analysis on top of the shared RF-DETR analyser.

    PYTHONPATH=../rfdetr_baseline python -m sam3_baseline.evaluate <run dir> --detector sam3.1-mps

The shared analyser (`rfdetr_baseline.analyze`, run with --mask-hud) already gives latency, class tables,
stability and change signal. This adds what an open vocabulary detector lets us ask:

- noun hit rates: does the noun that names the scene's content fire on it, and does it fire elsewhere
- gating AUROC for scores built from the nouns that name the target (not the shared COCO animal list)
- box quality against projected ground truth (the labeler test), see `labeler.py`
- per-frame and per-prompt cost
"""

import argparse
import json
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
from rfdetr_baseline.analyze import Analysis, auroc, auroc_se, iou, percentile_summary

from sam3_baseline import labeler

HOSTILE = ("creeper", "skeleton", "zombie", "spider", "enderman")
PASSIVE = ("cow", "pig", "sheep", "chicken")
MOBS = HOSTILE + PASSIVE + ("player", "person")
HAZARD = ("lava", "water", "cliff")
THRESHOLDS = (0.3, 0.5, 0.7)


def top_score(analysis: Analysis, detector: str, frame_id: str, names: tuple[str, ...], threshold: float) -> float:
    return max((d["conf"] for d in analysis.dets(detector, frame_id, threshold) if d["name"] in names), default=0.0)


def gating(analysis: Analysis, detector: str) -> dict:
    ids = analysis.eval_ids()
    labels = {i: analysis.frames[i]["labels"] for i in ids}
    targets = {
        "hostile_mob": (
            np.array([labels[i]["hostile_present"] for i in ids]),
            {"hostile nouns": HOSTILE, "any mob noun": MOBS},
        ),
        "any_mob": (np.array([bool(labels[i]["mobs"]) for i in ids]), {"any mob noun": MOBS}),
        "hazard_frame": (
            np.array([labels[i]["hazard"] is not None for i in ids]),
            {"lava/water/cliff": HAZARD, "lava/water": ("lava", "water")},
        ),
        "lava_or_water": (
            np.array([labels[i]["hazard"] in ("lava", "water") for i in ids]),
            {"lava/water": ("lava", "water")},
        ),
    }
    out: dict = {}
    for target, (positive, score_sets) in targets.items():
        n_pos, n_neg = int(positive.sum()), int((~positive).sum())
        rows = {}
        for label, names in score_sets.items():
            for t in (0.1, 0.3, 0.5):
                scores = np.array([top_score(analysis, detector, i, names, t) for i in ids])
                a = auroc(scores, positive)
                rows[f"{label} max_conf @{t}"] = {"auroc": round(a, 3), "se": round(auroc_se(a, n_pos, n_neg), 3)}
        out[target] = {"n_pos": n_pos, "n_neg": n_neg, "scores": rows}
    return out


def expected_nouns(labels: dict) -> set[str]:
    nouns = {"husk": "zombie"}
    return {nouns.get(m, m) for m in labels["mobs"]} | ({labels["hazard"]} if labels["hazard"] else set())


def noun_hits(analysis: Analysis, detector: str) -> dict:
    """Per eval scene group: share of frames where the expected noun fires, and where each noun fires without being expected."""
    ids = analysis.eval_ids()
    result: dict = {}
    for t in THRESHOLDS:
        hit: dict[str, list[bool]] = defaultdict(list)
        spurious: dict[str, list[bool]] = defaultdict(list)
        for i in ids:
            labels = analysis.frames[i]["labels"]
            want = expected_nouns(labels)
            if labels["category"] == "target":
                want = want | {"gold block"}
            fired = {d["name"] for d in analysis.dets(detector, i, t)}
            for noun in want:
                hit[noun].append(noun in fired)
            for noun in analysis.classes_of(detector):
                if noun not in want:
                    spurious[noun].append(noun in fired)
        result[f"@{t}"] = {
            "expected noun fires": {
                n: {"frames": len(v), "rate": round(float(np.mean(v)), 2)} for n, v in sorted(hit.items())
            },
            "fires although absent from the scene": {
                n: {"frames": len(v), "rate": round(float(np.mean(v)), 2)} for n, v in sorted(spurious.items())
            },
        }
    return result


def run_noun_rates(analysis: Analysis, detector: str) -> dict:
    run_ids = [i for i, f in analysis.frames.items() if f["source"] == "run"]
    out = {}
    for t in (0.1, 0.3, 0.5, 0.7):
        counts: Counter = Counter()
        for i in run_ids:
            counts.update({d["name"] for d in analysis.dets(detector, i, t)})
        out[f"@{t}"] = {"frames": len(run_ids), **{n: round(c / len(run_ids), 3) for n, c in counts.most_common()}}
    return out


SMALL_PX2 = 1000.0


def size_bin(truth: labeler.Truth) -> str:
    area = (truth.box[2] - truth.box[0]) * (truth.box[3] - truth.box[1])
    return "small" if area < SMALL_PX2 else "large"


def match(truths: list[labeler.Truth], dets: list[dict]) -> list[float]:
    """Best IoU per truth box among detections of the same noun."""
    return [max((iou(t.box, d["box"]) for d in dets if d["name"] == t.name), default=0.0) for t in truths]


def labeler_quality(
    analysis: Analysis, detector: str, truth: dict[str, list[labeler.Truth]], group: dict[str, str]
) -> dict:
    """Per (truth source, noun): recall and mean best IoU of the same-noun boxes, and precision of those boxes."""
    rows: dict = {}
    for t in THRESHOLDS:
        agg: dict = defaultdict(lambda: defaultdict(float))
        for frame_id, truths in truth.items():
            dets = analysis.dets(detector, frame_id, t)
            for tr, best in zip(truths, match(truths, dets)):
                a = agg[(group[frame_id], tr.name)]
                a["truth"] += 1
                a["hit"] += best >= 0.5
                a["iou"] += best
                if size_bin(tr) == "large":
                    a["large"] += 1
                    a["large_hit"] += best >= 0.5
                    a["large_iou"] += best
            for noun in {tr.name for tr in truths}:
                same = [d for d in dets if d["name"] == noun]
                a = agg[(group[frame_id], noun)]
                a["dets"] += len(same)
                a["matched"] += sum(any(iou(tr.box, d["box"]) >= 0.5 for tr in truths if tr.name == noun) for d in same)

        def ratio(num: float, den: float) -> float | None:
            return round(num / den, 2) if den else None

        rows[f"@{t}"] = {
            f"{g} / {noun}": {
                "truth_boxes": int(a["truth"]),
                "recall@iou0.5": ratio(a["hit"], a["truth"]),
                "mean_best_iou": ratio(a["iou"], a["truth"]),
                "large_boxes(>=1000px2)": int(a["large"]),
                "large_recall@iou0.5": ratio(a["large_hit"], a["large"]),
                "large_mean_best_iou": ratio(a["large_iou"], a["large"]),
                "detections_in_those_frames": int(a["dets"]),
                "precision@iou0.5": ratio(a["matched"], a["dets"]),
            }
            for (g, noun), a in sorted(agg.items())
        }
    return rows


def mob_confusion(analysis: Analysis, detector: str, truth: dict[str, list[labeler.Truth]]) -> dict:
    """For each mob truth box, which noun the best-overlapping detection (IoU >= 0.5, any noun) carries."""
    mobs = {"creeper", "skeleton", "zombie", "cow", "sheep", "pig"}
    out: dict = {}
    for t in (0.1, 0.3, 0.5):
        table: dict[str, Counter] = defaultdict(Counter)
        for frame_id, truths in truth.items():
            dets = analysis.dets(detector, frame_id, t)
            for tr in (x for x in truths if x.name in mobs):
                hits = [d for d in dets if iou(tr.box, d["box"]) >= 0.5]
                best = max(hits, key=lambda d: d["conf"], default=None)
                table[tr.name][best["name"] if best else "(nothing)"] += 1
        out[f"@{t}"] = {k: dict(v.most_common()) for k, v in sorted(table.items())}
    return out


def build_truth(analysis: Analysis, root: Path) -> tuple[dict[str, list[labeler.Truth]], dict[str, str]]:
    manifest = {
        c["id"]: c for c in (json.loads(line) for line in (root / "eval/manifest.jsonl").read_text().splitlines())
    }
    truth: dict[str, list[labeler.Truth]] = {}
    group: dict[str, str] = {}
    for i in analysis.eval_ids():
        found = labeler.eval_truth(manifest[i])
        if found:
            truth[i] = found
            group[i] = f"eval {manifest[i]['setting']}"
    by_run: dict[str, list[dict]] = defaultdict(list)
    for f in analysis.frames.values():
        if f["source"] == "run":
            by_run[f["run"]].append(f)
    runs_dir = labeler.repo_root() / "logs/runs"
    for run, frames in by_run.items():
        try:
            found = labeler.run_truth(runs_dir / run, frames)
        except (FileNotFoundError, KeyError):
            continue
        for fid, tr in found.items():
            if tr:
                truth[fid] = tr
                group[fid] = "run"
    return truth, group


def cost(analysis: Analysis, detector: str, prompts: int) -> dict:
    """Latency of the rows measured on the M4 only; merged rows from other devices keep their own latency."""
    rows = [r for r in analysis.det[detector].values() if r.get("device", "m4-mps") == "m4-mps"]
    ground = [r["ground_ms"] for r in rows]
    return {
        "frame": percentile_summary([r["latency_ms"] for r in rows]),
        "image_encode": percentile_summary([r["encode_ms"] for r in rows]),
        "prompts_total": percentile_summary(ground),
        "per_prompt_ms_p50": round(float(np.median(ground)) / prompts, 1),
        "prompts": prompts,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--detector", required=True)
    parser.add_argument("--no-mask-hud", action="store_true")
    parser.add_argument(
        "--rename", default="", help="prompt=noun pairs: score a rephrased prompt as the noun it stands for"
    )
    args = parser.parse_args()
    analysis = Analysis(args.out_dir, [args.detector], mask_hud=not args.no_mask_hud)
    meta = json.loads((args.out_dir / f"{args.detector}.meta.json").read_text())
    renames = dict(pair.split("=") for pair in args.rename.split(",") if pair)
    for row in analysis.det[args.detector].values():
        for d in row["detections"]:
            d["name"] = renames.get(d["name"], d["name"])
    classes = sorted({renames.get(c, c) for c in meta["classes"]})
    analysis.classes_of = lambda _detector: classes
    truth, group = build_truth(analysis, labeler.repo_root())
    result = {
        "detector": args.detector,
        "mask_hud": not args.no_mask_hud,
        "noun_hits": noun_hits(analysis, args.detector),
        "run_frame_noun_rates": run_noun_rates(analysis, args.detector),
        "gating": gating(analysis, args.detector),
        "labeler": labeler_quality(analysis, args.detector, truth, group),
        "mob_noun_confusion": mob_confusion(analysis, args.detector, truth),
        "cost": cost(analysis, args.detector, len(meta["classes"])),
    }
    result["renames"] = renames
    suffix = ("" if result["mask_hud"] else "_raw") + ("_renamed" if renames else "")
    (args.out_dir / f"sam3_eval{suffix}.json").write_text(json.dumps(result, indent=1))


if __name__ == "__main__":
    main()
