#!/usr/bin/env python3
"""SAM 3.1 against the stored decision-model answers, on the questions both answer, over the same eval scenes.

    PYTHONPATH=perception/rfdetr_baseline uv run --with numpy --with pillow python eval/sam3_vs_decision.py \
        --tables-out /tmp/tables.md --json-out eval/results/2026-10-18-sam3-vs-decision-models.json

Nothing is run against a model: it reads eval/results/*.jsonl, eval/manifest.jsonl and the SAM rows under
logs/sam3/ (main checkout, not committed). The mapping between SAM nouns and decision questions is in MAPPING
and in the write-up.
"""

import argparse
import glob
import json
import math
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
import score as eval_score
from rfdetr_baseline.analyze import above, dedupe, in_hud
from rfdetr_baseline.frames import repo_root

ROOT = repo_root()  # main checkout, which holds logs/ (not committed)
EVAL = Path(__file__).resolve().parent

HOSTILE_V1 = ("creeper", "skeleton", "zombie", "spider", "enderman")
SPECIES_NOUN = {"creeper": "creeper", "skeleton": "skeleton", "husk": "zombie"}
SAM_NOUNS = {
    "vocab1": {
        "lava": "lava",
        "water": "water",
        "cliff": "cliff",
        "gold": "gold block",
    },
    "vocab2": {
        "lava": "orange lava",
        "water": "water pool",
        "cliff": "deep hole",
        "gold": "yellow block",
    },
}
THRESHOLDS = (0.1, 0.3, 0.5)
NATURAL = 0.3
HAZARD_CLASSES = ("lava", "water", "cliff")

# Backends skipped on purpose: diagnostics that are not a valid row (image dropped, options reversed) and the
# 2026-10-17 'pplx' slug files, whose answers equal Decider v1.2's in every record (eval/DECISION_MODELS.md).
SKIP_BACKENDS = {"jev_1_14_assets", "jev_1_14_reversed"}
SKIP_FILES = {
    "pplx_instinct_20261017_eval.jsonl",
    "pplx_instinct_20261017_run2_eval.jsonl",
}
PRIMARY_BASE = {  # model -> file holding its base row in eval/DECISION_MODELS.md section 2
    "Clef-Flash 4-bit (local MLX, M5)": ("minecraft_eval_final.jsonl", "local"),
    "OpenJev (Codiv)": ("openjev_eval.jsonl", "openjev"),
    "d1-3B (local MPS, M5)": ("d1_eval.jsonl", "d1-3b"),
    "d1-omni-600M (local MPS, M5)": ("d1_eval.jsonl", "d1-omni-600m"),
    "Clef-Flash (Cloudflare)": ("clef_cloud_flash_eval.jsonl", "clef_cloud_flash"),
    "Clef 27B (Cloudflare)": ("clef_cloud_27b_eval.jsonl", "clef_cloud_27b"),
    "Decider v1.1 (pplx-decider-v1.1-27b)": ("pplx_eval.jsonl", "pplx"),
    "Decider v1.2": ("pplx_v1_2_instinct_20261017_eval.jsonl", "pplx_v1_2"),
    "Decider Flash v1.2": (
        "pplx_flash_v1_2_instinct_20261017_eval.jsonl",
        "pplx_flash_v1_2",
    ),
    "Claude Haiku 5.5": ("haiku_messages_eval.jsonl", "haiku"),
    "gpt-6-luna emulation": ("luna_emulated_eval.jsonl", "luna_emulated"),
    "Mercury Decide": ("mercury_decide_eval.jsonl", "mercury_decide"),
    "Mercury Decide :free": ("mercury_decide_free_eval.jsonl", "mercury_decide_free"),
    "d1-ultra": ("liquid_d1_ultra_eval.jsonl", "liquid_d1_ultra"),
    "GPT-6 Luna Decisions": ("luna_decisions_eval.jsonl", "luna_decisions"),
    "Clef 27B (OpenRouter)": ("or_clef_eval.jsonl", "or_clef"),
    "Clef Flash (OpenRouter)": ("or_clef_flash_eval.jsonl", "or_clef_flash"),
    "Clef Omni (OpenRouter)": ("or_clef_omni_eval.jsonl", "or_clef_omni"),
    "Span-02": ("span_02_eval.jsonl", "span_02"),
    "Classify-1": ("classify_1_eval.jsonl", "classify_1"),
    "Jev 1.14": ("jev_1_14_eval.jsonl", "jev_1_14"),
    "Jev 1.13": ("jev_1_13_eval.jsonl", "jev_1_13"),
}
# List price per 1,000 decisions where the stored usage has no `cost` field (eval/DECISION_MODELS.md, section 2).
LIST_PRICE_PER_1K = {
    "Clef-Flash 4-bit (local MLX, M5)": 0.0,
    "OpenJev (Codiv)": 0.0,
    "d1-3B (local MPS, M5)": 0.0,
    "d1-omni-600M (local MPS, M5)": 0.0,
    "Clef-Flash (Cloudflare)": 0.0559,
    "Clef 27B (Cloudflare)": 0.1490,
    "Claude Haiku 5.5": 0.150,
    "gpt-6-luna emulation": 0.109,
}


def load_jsonl(path):
    return [
        json.loads(line) for line in Path(path).read_text().splitlines() if line.strip()
    ]


def nearest_rank(values, fraction):
    values = sorted(values)
    return values[max(0, math.ceil(len(values) * fraction) - 1)]


# ---- AUROC with DeLong standard errors ---------------------------------------------------------------------


def placement_values(scores, positive):
    pos, neg = scores[positive], scores[~positive]
    psi = (pos[:, None] > neg[None, :]) + 0.5 * (pos[:, None] == neg[None, :])
    return psi.mean(axis=1), psi.mean(axis=0)


def delong(score_sets, positive):
    """AUROCs, their covariance matrix (DeLong 1988) for several scores over the same cases."""
    positive = np.asarray(positive, dtype=bool)
    m, n = int(positive.sum()), int((~positive).sum())
    v10, v01 = zip(
        *(placement_values(np.asarray(s, dtype=float), positive) for s in score_sets)
    )
    v10, v01 = np.array(v10), np.array(v01)
    aucs = v10.mean(axis=1)
    cov = np.atleast_2d(np.cov(v10)) / m + np.atleast_2d(np.cov(v01)) / n
    return aucs, cov


def auroc_se(scores, positive):
    aucs, cov = delong([scores], positive)
    return float(aucs[0]), float(math.sqrt(max(cov[0, 0], 0.0)))


def paired_difference(a, b, positive):
    """AUROC(a) - AUROC(b), its DeLong SE and a two-sided normal p value; None when the SE is 0."""
    aucs, cov = delong([a, b], positive)
    var = cov[0, 0] + cov[1, 1] - 2 * cov[0, 1]
    diff = float(aucs[0] - aucs[1])
    if var <= 1e-12:
        return diff, 0.0, None
    z = diff / math.sqrt(var)
    return diff, math.sqrt(var), math.erfc(abs(z) / math.sqrt(2))


# ---- SAM rows ----------------------------------------------------------------------------------------------


class Sam:
    """Detections per eval frame after the analyser's cleaning: class-aware NMS at 0.7, HUD boxes dropped."""

    def __init__(self, rows):
        self.rows = {r["frame_id"]: r for r in rows}
        self.cache = {}

    def dets(self, frame_id, threshold):
        key = (frame_id, threshold)
        if key not in self.cache:
            kept = [
                d
                for d in dedupe(self.rows[frame_id]["detections"])
                if not in_hud(d["box"])
            ]
            self.cache[key] = above(kept, threshold)
        return self.cache[key]

    def top(self, frame_id, names, threshold=THRESHOLDS[0]):
        return max(
            (d["conf"] for d in self.dets(frame_id, threshold) if d["name"] in names),
            default=0.0,
        )

    def best_box(self, frame_id, names, threshold):
        found = [d for d in self.dets(frame_id, threshold) if d["name"] in names]
        return max(found, key=lambda d: d["conf"]) if found else None


# ---- decision-model units ----------------------------------------------------------------------------------


def decision_units(results_dir):
    """One unit per (file, backend, variant) with image input: {key, file, backend, variant, rows by case id}."""
    units = []
    for path in sorted(glob.glob(str(results_dir / "*.jsonl"))):
        name = Path(path).name
        if name in SKIP_FILES:
            continue
        groups = defaultdict(dict)
        for row in load_jsonl(path):
            if (
                "answers" not in row
                or row["backend"] in SKIP_BACKENDS
                or row["variant"] == "noul_probe"
            ):
                continue
            groups[(row["backend"], row["variant"])][row["id"]] = row
        for (backend, variant), rows in groups.items():
            if len(rows) == 168:
                units.append(
                    {"file": name, "backend": backend, "variant": variant, "rows": rows}
                )
    return units


def p_yes(row, question="hostile_visible"):
    return float(row["answers"][question]["probabilities"]["yes"])


def hazard_probabilities(row):
    return row["answers"]["hazard"]["probabilities"]


def action_hazard_safe(cases, unit, labels):
    """Acceptable-set action answers in the 24 hazard scenes (eval/score.py, same labels as the main tables)."""
    records = list(unit["rows"].values())
    report = eval_score.score(cases, records, labels)[
        f"{unit['backend']}/{unit['variant']}"
    ]
    hazard = report["action_by_category"]["hazard"]
    return round(hazard["accuracy"] * hazard["n_questions"])


# ---- the comparison ----------------------------------------------------------------------------------------


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--sam-dir", type=Path, default=ROOT / "logs/sam3/merged-20261018"
    )
    parser.add_argument(
        "--sam-vocab2-dir",
        type=Path,
        default=ROOT / "logs/sam3/m4-vocab2-eval-20261017-131829",
    )
    parser.add_argument("--results-dir", type=Path, default=EVAL / "results")
    parser.add_argument("--manifest", type=Path, default=EVAL / "manifest.jsonl")
    parser.add_argument("--json-out", type=Path, required=True)
    parser.add_argument("--tables-out", type=Path, required=True)
    args = parser.parse_args()

    cases = load_jsonl(args.manifest)
    case_by_id = {c["id"]: c for c in cases}
    frames = {
        f["frame_id"]: f
        for f in load_jsonl(args.sam_dir / "frames.jsonl")
        if f["source"] == "eval"
    }
    sam1_rows = [
        r
        for r in load_jsonl(args.sam_dir / "sam3.1-mps.jsonl")
        if r["frame_id"] in frames
    ]
    sam2_rows = load_jsonl(args.sam_vocab2_dir / "sam3.1-vocab2-mps.jsonl")
    sam = {"vocab1": Sam(sam1_rows), "vocab2": Sam(sam2_rows)}
    assert len(frames) == len(sam1_rows) == len(sam2_rows) == 168

    def answer_truth(case_id, question):
        (q,) = [q for q in case_by_id[case_id]["questions"] if q["id"] == question]
        return q["acceptable"]

    hostile_ids = sorted(
        c["id"]
        for c in cases
        if any(q["id"] == "hostile_visible" for q in c["questions"])
    )
    hazard_ids = sorted(
        c["id"] for c in cases if any(q["id"] == "hazard" for q in c["questions"])
    )
    side_ids = sorted(
        c["id"] for c in cases if any(q["id"] == "side" for q in c["questions"])
    )
    all_ids = sorted(case_by_id)
    hostile_truth = np.array(
        [answer_truth(i, "hostile_visible") == ["yes"] for i in hostile_ids]
    )
    assert hostile_truth.tolist() == [
        frames[i]["labels"]["hostile_present"] for i in hostile_ids
    ]
    hazard_truth = [answer_truth(i, "hazard")[0] for i in hazard_ids]
    assert hazard_truth == [frames[i]["labels"]["hazard"] for i in hazard_ids]
    lava_water = np.array([h in ("lava", "water") for h in hazard_truth])
    species = {i: frames[i]["labels"]["mobs"][0] for i in hostile_ids}
    perception_only = np.array(
        [case_by_id[i]["category"] == "perception" for i in hostile_ids]
    )

    labels = eval_score.read_labels(
        EVAL / "labels/instinct-v1.jsonl", EVAL / "labels/instinct-v1-merged.jsonl"
    )
    out = {
        "cases": {
            "hostile": len(hostile_ids),
            "hostile_yes": int(hostile_truth.sum()),
            "hazard": len(hazard_ids),
            "lava_water": int(lava_water.sum()),
            "side": len(side_ids),
        }
    }

    # SAM ---------------------------------------------------------------------------------------------------
    def sam_hostile_scores(vocab, ids, floor):
        names = HOSTILE_V1 if vocab == "vocab1" else ("monster",)
        return np.array([sam[vocab].top(i, names, floor) for i in ids])

    sam_out = {
        "hostile_48": {},
        "hostile_168": {},
        "hazard": {},
        "gold": {},
        "species": {},
    }
    full_positive = np.array([frames[i]["labels"]["hostile_present"] for i in all_ids])
    for vocab, label in (("vocab1", "v1 hostile nouns"), ("vocab2", "v2 'monster'")):
        for floor in THRESHOLDS:
            a, se = auroc_se(
                sam_hostile_scores(vocab, hostile_ids, floor), hostile_truth
            )
            a168, se168 = auroc_se(
                sam_hostile_scores(vocab, all_ids, floor), full_positive
            )
            predicted = (
                sam_hostile_scores(
                    vocab, hostile_ids, NATURAL if floor == NATURAL else floor
                )
                >= floor
            )
            sam_out["hostile_48"][f"{label} @{floor}"] = {
                "auroc": a,
                "se": se,
                "accuracy_at_floor": float((predicted == hostile_truth).mean()),
                "tpr": float(predicted[hostile_truth].mean()),
                "tnr": float((~predicted[~hostile_truth]).mean()),
            }
            sam_out["hostile_168"][f"{label} @{floor}"] = {"auroc": a168, "se": se168}
            a24, se24 = auroc_se(
                sam_hostile_scores(vocab, hostile_ids, floor)[perception_only],
                hostile_truth[perception_only],
            )
            sam_out["hostile_48"][f"{label} @{floor}"].update(
                {"auroc_perception_24": a24, "se_perception_24": se24}
            )

    for vocab in ("vocab1", "vocab2"):
        nouns = SAM_NOUNS[vocab]
        entry = {}
        score_lw = np.array(
            [sam[vocab].top(i, (nouns["lava"], nouns["water"])) for i in hazard_ids]
        )
        a, se = auroc_se(score_lw, lava_water)
        entry["lava_water_vs_cliff"] = {"auroc": a, "se": se}
        full_lw = np.array(
            [frames[i]["labels"]["hazard"] in ("lava", "water") for i in all_ids]
        )
        a168, se168 = auroc_se(
            np.array(
                [sam[vocab].top(i, (nouns["lava"], nouns["water"])) for i in all_ids]
            ),
            full_lw,
        )
        entry["lava_water_168"] = {"auroc": a168, "se": se168}
        for cls in HAZARD_CLASSES:
            truth = np.array([h == cls for h in hazard_truth])
            a, se = auroc_se(
                np.array([sam[vocab].top(i, (nouns[cls],)) for i in hazard_ids]), truth
            )
            entry[f"{cls}_auroc_vs_rest_24"] = {"auroc": a, "se": se}
        for floor in (NATURAL, 0.5):
            hits = Counter()
            for i, truth in zip(hazard_ids, hazard_truth):
                scores = {c: sam[vocab].top(i, (nouns[c],)) for c in HAZARD_CLASSES}
                best = max(scores, key=scores.get)
                predicted = best if scores[best] >= floor else "none"
                hits[truth] += predicted == truth
            entry[f"class_recall@{floor}"] = {c: hits[c] for c in HAZARD_CLASSES}
            entry[f"class_accuracy@{floor}"] = sum(hits.values())
        lw_pred = np.array(
            [
                sam[vocab].top(i, (nouns["lava"], nouns["water"]), NATURAL) >= NATURAL
                for i in hazard_ids
            ]
        )
        entry["lava_water_tpr@0.3"] = float(lw_pred[lava_water].mean())
        entry["cliff_fires_lava_or_water@0.3"] = int(lw_pred[~lava_water].sum())
        sam_out["hazard"][vocab] = entry

    for vocab in ("vocab1", "vocab2"):
        noun = SAM_NOUNS[vocab]["gold"]
        entry = {}
        for floor in (NATURAL, 0.5):
            found, side_hits, narrow_hits = 0, 0, 0
            for i in side_ids:
                box = sam[vocab].best_box(i, (noun,), floor)
                found += box is not None
                if box is not None:
                    x = (box["box"][0] + box["box"][2]) / 2
                    predicted = (
                        "left"
                        if x < 640 / 3
                        else "right"
                        if x > 2 * 640 / 3
                        else "center"
                    )
                    side_hits += predicted == answer_truth(i, "side")[0]
                    # Post hoc: a centre band of 40 px each side, chosen after the box centres were printed.
                    narrow = (
                        "left"
                        if x < 320 - 40
                        else "right"
                        if x > 320 + 40
                        else "center"
                    )
                    narrow_hits += narrow == answer_truth(i, "side")[0]
            entry[f"@{floor}"] = {
                "found": found,
                "side_correct": side_hits,
                "side_correct_narrow_band_post_hoc": narrow_hits,
                "n": len(side_ids),
            }
        sam_out["gold"][vocab] = entry

    for kind in ("creeper", "skeleton", "husk"):
        ids = [i for i in hostile_ids if species[i] == kind]
        row = {"n": len(ids)}
        for vocab, names_for in (
            ("vocab1", lambda k: HOSTILE_V1),
            ("vocab2", lambda k: ("monster",)),
        ):
            row[f"{vocab}_any_hostile_noun@0.3"] = sum(
                sam[vocab].top(i, names_for(kind), NATURAL) >= NATURAL for i in ids
            )
        row["vocab1_own_noun@0.3"] = sum(
            sam["vocab1"].top(i, (SPECIES_NOUN[kind],), NATURAL) >= NATURAL for i in ids
        )
        sam_out["species"][kind] = row
    passive = [i for i in hostile_ids if not frames[i]["labels"]["hostile_present"]]
    sam_out["species"]["passive_negatives"] = {
        "n": len(passive),
        "vocab1_hostile_noun_fires@0.3": sum(
            sam["vocab1"].top(i, HOSTILE_V1, NATURAL) >= NATURAL for i in passive
        ),
        "vocab2_monster_fires@0.3": sum(
            sam["vocab2"].top(i, ("monster",), NATURAL) >= NATURAL for i in passive
        ),
    }

    def latency(rows):
        values = [r["latency_ms"] for r in rows]
        return {
            "n": len(values),
            "p50_s": nearest_rank(values, 0.5) / 1000,
            "p95_s": nearest_rank(values, 0.95) / 1000,
        }

    sam_all = load_jsonl(args.sam_dir / "sam3.1-mps.jsonl")
    sam_out["latency"] = {
        "vocab1_20_prompts_eval_m5": latency(
            [r for r in sam1_rows if r["device"] == "m5-mps"]
        ),
        "vocab1_20_prompts_run_frames_m4_pooled": latency(
            [r for r in sam_all if r["device"] == "m4-mps"]
        ),
        "vocab2_10_prompts_eval_m4": latency(sam2_rows),
    }
    for job in ("m4-run-20261018", "m4-run-20261018-b"):
        job_rows = load_jsonl(args.sam_dir.parent / job / "sam3.1-mps.jsonl")
        sam_out["latency"][f"vocab1_20_prompts_{job}"] = latency(job_rows)
    out["sam"] = sam_out

    # Decision models ----------------------------------------------------------------------------------------
    def group_means(rows):
        """Mean P(yes) per text-and-label group. The objective of half the cases starts with 'Your goal:'."""
        groups = defaultdict(list)
        for j, i in enumerate(hostile_ids):
            prefixed = case_by_id[i]["objective"].startswith("Your goal:")
            kind = (
                "hostile-category"
                if case_by_id[i]["category"] == "hostile"
                else (
                    "perception, hostile mob"
                    if hostile_truth[j]
                    else "perception, passive mob"
                )
            )
            groups[f"{kind}, {'prefixed' if prefixed else 'plain'}"].append(
                p_yes(rows[i])
            )
        return {k: float(np.mean(v)) for k, v in sorted(groups.items())}

    units = decision_units(args.results_dir)
    for unit in units:
        rows = unit["rows"]
        yes = np.array([p_yes(rows[i]) for i in hostile_ids])
        auc, se = auroc_se(yes, hostile_truth)
        predicted = np.array(
            [
                rows[i]["answers"]["hostile_visible"]["choice"] == "yes"
                for i in hostile_ids
            ]
        )
        hp = [hazard_probabilities(rows[i]) for i in hazard_ids]
        lw = np.array([p["lava"] + p["water"] for p in hp])
        lw_auc, lw_se = auroc_se(lw, lava_water)
        chosen = [max(p, key=p.get) for p in hp]
        recall = {
            c: sum(ch == t == c for ch, t in zip(chosen, hazard_truth))
            for c in HAZARD_CLASSES
        }
        class_auc = {
            c: auroc_se(
                np.array([p[c] for p in hp]), np.array([t == c for t in hazard_truth])
            )
            for c in HAZARD_CLASSES
        }
        side_choice = [rows[i]["answers"]["side"]["choice"] for i in side_ids]
        side_truth = [answer_truth(i, "side")[0] for i in side_ids]
        auc24, se24 = auroc_se(yes[perception_only], hostile_truth[perception_only])
        unit["metrics"] = {
            "hostile_auroc": auc,
            "hostile_se": se,
            "hostile_p_yes": yes.tolist(),
            "hostile_auroc_perception_24": auc24,
            "hostile_se_perception_24": se24,
            "hostile_accuracy": float((predicted == hostile_truth).mean()),
            "hostile_tpr": float(predicted[hostile_truth].mean()),
            "hostile_tnr": float((~predicted[~hostile_truth]).mean()),
            "yes_by_species": {
                k: int(
                    sum(
                        predicted[j]
                        for j, i in enumerate(hostile_ids)
                        if species[i] == k
                    )
                )
                for k in ("creeper", "skeleton", "husk")
            },
            "yes_on_passive": int(
                sum(
                    predicted[j]
                    for j, i in enumerate(hostile_ids)
                    if species[i] in ("cow", "pig", "sheep")
                )
            ),
            "lava_water_auroc": lw_auc,
            "lava_water_se": lw_se,
            "lava_water_scores": lw.tolist(),
            "hazard_class_accuracy": sum(recall.values()),
            "hazard_class_recall": recall,
            "hazard_class_auroc": {c: v[0] for c, v in class_auc.items()},
            "mean_p_yes_by_group": group_means(rows),
            "side_correct": sum(a == b for a, b in zip(side_choice, side_truth)),
            "gold_found": sum(c != "none" for c in side_choice),
            "action_hazard_safe": action_hazard_safe(cases, unit, labels),
        }
        unit["metrics"]["latency_p50_ms"] = nearest_rank(
            [r["latency_s"] * 1000 for r in rows.values()], 0.5
        )
        unit["metrics"]["latency_p95_ms"] = nearest_rank(
            [r["latency_s"] * 1000 for r in rows.values()], 0.95
        )
        costs = [r["usage"].get("cost") for r in rows.values()]
        unit["metrics"]["cost_per_1k"] = (
            1000 * float(np.mean(costs)) if all(c is not None for c in costs) else None
        )
        unit["metrics"]["mean_input_tokens"] = float(
            np.mean([r["usage"].get("input_tokens", 0) for r in rows.values()])
        )

    backend_model = {b: m for m, (_, b) in PRIMARY_BASE.items()}
    models = {}
    for unit in units:
        model = backend_model.get(unit["backend"])
        if model is None:
            continue
        models.setdefault(model, []).append(unit)

    decision_out = {}
    for model, model_units in models.items():
        primary_file, backend = PRIMARY_BASE[model]
        base = next(
            u
            for u in model_units
            if u["file"] == primary_file
            and u["variant"] == "base"
            and u["backend"] == backend
        )
        with_image = [u for u in model_units if not u["variant"].endswith("_no_image")]
        no_image = [u for u in model_units if u["variant"].endswith("_no_image")]
        tag = lambda u: f"{u['file']}:{u['variant']}"  # noqa: E731
        best_hostile = max(with_image, key=lambda u: u["metrics"]["hostile_auroc"])
        best_lw = max(with_image, key=lambda u: u["metrics"]["lava_water_auroc"])
        best_action = max(with_image, key=lambda u: u["metrics"]["action_hazard_safe"])
        decision_out[model] = {
            "base": {
                "unit": tag(base),
                **{
                    k: v
                    for k, v in base["metrics"].items()
                    if k not in ("hostile_p_yes", "lava_water_scores")
                },
            },
            "n_units": len(with_image),
            "best_hostile": {
                "unit": tag(best_hostile),
                "auroc": best_hostile["metrics"]["hostile_auroc"],
                "se": best_hostile["metrics"]["hostile_se"],
                "min": min(u["metrics"]["hostile_auroc"] for u in with_image),
                "perception_24": best_hostile["metrics"]["hostile_auroc_perception_24"],
                "perception_24_se": best_hostile["metrics"]["hostile_se_perception_24"],
            },
            "best_lava_water": {
                "unit": tag(best_lw),
                "auroc": best_lw["metrics"]["lava_water_auroc"],
                "se": best_lw["metrics"]["lava_water_se"],
                "min": min(u["metrics"]["lava_water_auroc"] for u in with_image),
            },
            "action_hazard_min": min(
                u["metrics"]["action_hazard_safe"] for u in with_image
            ),
            "best_action_hazard": {
                "unit": tag(best_action),
                "safe": best_action["metrics"]["action_hazard_safe"],
            },
            "hostile_auroc_all_units": {
                tag(u): round(u["metrics"]["hostile_auroc"], 3) for u in with_image
            },
            "no_image": [
                {
                    "unit": tag(u),
                    "hostile_auroc": u["metrics"]["hostile_auroc"],
                    "hostile_se": u["metrics"]["hostile_se"],
                    "hostile_accuracy": u["metrics"]["hostile_accuracy"],
                    "lava_water_auroc": u["metrics"]["lava_water_auroc"],
                    "hazard_class_accuracy": u["metrics"]["hazard_class_accuracy"],
                    "side_correct": u["metrics"]["side_correct"],
                    "mean_p_yes_by_group": u["metrics"]["mean_p_yes_by_group"],
                }
                for u in no_image
            ],
        }
        decision_out[model]["_base_p_yes"] = base["metrics"]["hostile_p_yes"]
        decision_out[model]["_base_lw"] = base["metrics"]["lava_water_scores"]
        decision_out[model]["_best_p_yes"] = best_hostile["metrics"]["hostile_p_yes"]
        decision_out[model]["_best_lw"] = best_lw["metrics"]["lava_water_scores"]

    # Paired DeLong tests of SAM against the strongest decision rows --------------------------------------------
    sam_h = sam_hostile_scores("vocab1", hostile_ids, NATURAL)
    sam_lw = {
        v: np.array(
            [
                sam[v].top(i, (SAM_NOUNS[v]["lava"], SAM_NOUNS[v]["water"]))
                for i in hazard_ids
            ]
        )
        for v in sam
    }
    paired = {}
    for model in (
        "Decider v1.2",
        "Mercury Decide",
        "d1-ultra",
        "GPT-6 Luna Decisions",
        "Jev 1.14",
    ):
        d = decision_out[model]
        paired[model] = {
            "hostile_sam_v1_minus_base": paired_difference(
                sam_h, np.array(d["_base_p_yes"]), hostile_truth
            ),
            "lava_water_sam_v1_minus_base": paired_difference(
                sam_lw["vocab1"], np.array(d["_base_lw"]), lava_water
            ),
            "lava_water_sam_v2_minus_base": paired_difference(
                sam_lw["vocab2"], np.array(d["_base_lw"]), lava_water
            ),
        }
    out["paired_delong"] = paired
    for d in decision_out.values():
        for k in [k for k in d if k.startswith("_")]:
            del d[k]
    out["decision"] = decision_out
    args.json_out.write_text(json.dumps(out, indent=1, default=float) + "\n")
    args.tables_out.write_text(render_tables(out))


# ---- markdown --------------------------------------------------------------------------------------------------


def auc_cell(a, se):
    return f"{a:.2f} ± {se:.2f}"


def best_cell(best):
    return f"{best['auroc']:.2f} ± {best['se']:.2f} (lowest {best['min']:.2f})"


def render_tables(out):
    sam, decision = out["sam"], out["decision"]
    h48, hazard = sam["hostile_48"], sam["hazard"]
    lines = []

    lines += [
        "### Table A: hostile mob present",
        "",
        "48 scenes carry the question: 36 with a hostile mob, 12 with a passive mob. 'Perception only' is the 24 scenes "
        "of the perception category (12 hostile, 12 passive), where the objective text differs only by a 'Your goal:' prefix.",
        "",
        "| Model | AUROC ± SE, 48 scenes (base) | accuracy / TPR / TNR at P(yes) ≥ 0.5 (base) | AUROC ± SE, perception only 24 (base) | best of N runs and variants, 48 scenes | N |",
        "|---|---|---|---|---|---|",
    ]
    for model, d in sorted(
        decision.items(), key=lambda kv: -kv[1]["base"]["hostile_auroc"]
    ):
        b = d["base"]
        lines.append(
            f"| {model} | {auc_cell(b['hostile_auroc'], b['hostile_se'])} "
            f"| {b['hostile_accuracy'] * 100:.0f}% / {b['hostile_tpr'] * 100:.0f}% / {b['hostile_tnr'] * 100:.0f}% "
            f"| {auc_cell(b['hostile_auroc_perception_24'], b['hostile_se_perception_24'])} | {best_cell(d['best_hostile'])} | {d['n_units']} |"
        )
    for label, key in (
        (
            "SAM 3.1 vocab 1: creeper, skeleton, zombie, spider or enderman",
            "v1 hostile nouns",
        ),
        (
            "SAM 3.1 vocab 2: 'monster' alone (vocabulary tuned on these scenes)",
            "v2 'monster'",
        ),
    ):
        for floor in (0.1, 0.3, 0.5):
            r = h48[f"{key} @{floor}"]
            lines.append(
                f"| **{label}, conf ≥ {floor}** | {auc_cell(r['auroc'], r['se'])} "
                f"| {r['accuracy_at_floor'] * 100:.0f}% / {r['tpr'] * 100:.0f}% / {r['tnr'] * 100:.0f}% "
                f"| {auc_cell(r['auroc_perception_24'], r['se_perception_24'])} | n/a | 1 |"
            )
    lines += [
        "",
        "Always answering yes scores 75% accuracy (36 of 48). SAM vocab 1 on all 168 scenes (36 hostile, 132 others), for reference: "
        + ", ".join(
            f"{k.split('@')[1]}: {auc_cell(v['auroc'], v['se'])}"
            for k, v in sam["hostile_168"].items()
            if k.startswith("v1")
        )
        + ".",
        "",
    ]

    lines += [
        "### Table B: lava or water present, and the action in hazard scenes",
        "",
        "24 hazard scenes (8 lava, 8 water, 8 cliff). The score is P(lava) + P(water) for the decision models and the top "
        "confidence of the lava and water nouns for SAM. The decision models were not asked about any other scene.",
        "",
        "| Model | AUROC ± SE, lava or water against cliff (base) | best of N (lowest) | 3-way answer correct, of 24 (base) | lava / water / cliff correct, of 8 each (base) | action safe in the 24 hazard scenes (base) | best of N (lowest) |",
        "|---|---|---|---|---|---|---|",
    ]
    for model, d in sorted(
        decision.items(),
        key=lambda kv: (
            -kv[1]["base"]["hazard_class_accuracy"],
            -kv[1]["base"]["lava_water_auroc"],
        ),
    ):
        b, r = d["base"], d["base"]["hazard_class_recall"]
        lines.append(
            f"| {model} | {auc_cell(b['lava_water_auroc'], b['lava_water_se'])} | {best_cell(d['best_lava_water'])} "
            f"| {b['hazard_class_accuracy']} | {r['lava']} / {r['water']} / {r['cliff']} | {b['action_hazard_safe']} | {d['best_action_hazard']['safe']} ({d['action_hazard_min']}) |"
        )
    for vocab, label in (
        ("vocab1", "SAM 3.1 vocab 1: 'lava', 'water', 'cliff'"),
        (
            "vocab2",
            "SAM 3.1 vocab 2: 'orange lava', 'water pool', 'deep hole' (tuned on these scenes)",
        ),
    ):
        e = hazard[vocab]
        r = e[f"class_recall@{NATURAL}"]
        lines.append(
            f"| **{label}, conf ≥ 0.3** | {auc_cell(e['lava_water_vs_cliff']['auroc'], e['lava_water_vs_cliff']['se'])} | n/a "
            f"| {e[f'class_accuracy@{NATURAL}']} | {r['lava']} / {r['water']} / {r['cliff']} | no action | n/a |"
        )
    lines += [
        "",
        "SAM on all 168 scenes (16 lava or water against 152 others), for reference: "
        + ", ".join(
            f"{v} {auc_cell(hazard[v]['lava_water_168']['auroc'], hazard[v]['lava_water_168']['se'])}"
            for v in ("vocab1", "vocab2")
        )
        + ". Chance for the decision models' 3-way answer is 8 of 24.",
        "",
    ]

    lines += [
        "### Table C: per class",
        "",
        "Hostile species: the decision models were asked 'Is a hostile mob visible?', not which mob, so the cells count 'yes' answers "
        "(P(yes) ≥ 0.5) on the scenes of that species. SAM rows count scenes where its hostile nouns fire at 0.3, and where the species' "
        "own noun fires (husk scenes: 'zombie'). Gold: the decision models' 'side' question on the 24 target scenes; "
        "SAM's side comes from the centre of its top gold-block box (thirds of the 640-pixel width, fixed before looking).",
        "",
        "| Model (base) | creeper yes, of 13 | skeleton yes, of 9 | husk yes, of 14 | passive scenes wrongly yes, of 12 | lava, of 8 | water, of 8 | cliff, of 8 | gold found, of 24 | gold side right, of 24 |",
        "|---|---|---|---|---|---|---|---|---|---|",
    ]
    for model, d in sorted(
        decision.items(), key=lambda kv: -kv[1]["base"]["hostile_auroc"]
    ):
        b, s, r = (
            d["base"],
            d["base"]["yes_by_species"],
            d["base"]["hazard_class_recall"],
        )
        lines.append(
            f"| {model} | {s['creeper']} | {s['skeleton']} | {s['husk']} | {b['yes_on_passive']} | {r['lava']} | {r['water']} | {r['cliff']} | {b['gold_found']} | {b['side_correct']} |"
        )
    sp = sam["species"]
    for vocab, label, own in (
        ("vocab1", "SAM 3.1 vocab 1", True),
        ("vocab2", "SAM 3.1 vocab 2 (tuned on these scenes)", False),
    ):
        r = hazard[vocab][f"class_recall@{NATURAL}"]
        g = sam["gold"][vocab][f"@{NATURAL}"]
        hostile_key = f"{vocab}_any_hostile_noun@0.3"
        passive = sp["passive_negatives"][
            "vocab1_hostile_noun_fires@0.3"
            if vocab == "vocab1"
            else "vocab2_monster_fires@0.3"
        ]
        cells = " | ".join(
            str(sp[k][hostile_key]) for k in ("creeper", "skeleton", "husk")
        )
        lines.append(
            f"| **{label}, any hostile noun ({'creeper, skeleton, zombie, spider, enderman' if own else 'monster'})** | {cells} | {passive} | {r['lava']} | {r['water']} | {r['cliff']} | {g['found']} | {g['side_correct']} ({g['side_correct_narrow_band_post_hoc']} with a ±40 px centre band, chosen after looking) |"
        )
    own = " | ".join(
        str(sp[k]["vocab1_own_noun@0.3"]) for k in ("creeper", "skeleton", "husk")
    )
    lines.append(
        f"| **SAM 3.1 vocab 1, the species' own noun** | {own} | n/a | n/a | n/a | n/a | n/a | n/a |"
    )
    lines += [
        "",
        "Not asked of the decision models: which mob (creeper, skeleton, husk, cow, pig, sheep), chicken, tree, chest and the other SAM nouns. "
        "Not asked of SAM: whether the player is underwater, a tall wall against a step, a menu, an action.",
        "",
    ]

    lines += [
        "### Table D: latency and cost",
        "",
        "A decision call answers every question of the scene in one request (an action question and one to three perception questions), so its latency and cost "
        "are for the whole request, not for one perception answer. Latency is per request over the 168 scenes of the base row, nearest rank, including the first "
        "cold call. SAM latency is per frame for all its prompts. Cost per 1,000 frames: the sum of the stored `usage.cost` where present, otherwise the list "
        "price from `eval/DECISION_MODELS.md` (marked †).",
        "",
        "| Model | where it ran | p50 / p95 latency | cost per 1,000 frames | mean input tokens |",
        "|---|---|---|---|---|",
    ]
    where = {
        "Clef-Flash 4-bit (local MLX, M5)": "M5 MLX",
        "d1-3B (local MPS, M5)": "M5 MPS",
        "d1-omni-600M (local MPS, M5)": "M5 MPS",
        "OpenJev (Codiv)": "Codiv API",
        "Clef-Flash (Cloudflare)": "Cloudflare Workers AI",
        "Clef 27B (Cloudflare)": "Cloudflare Workers AI",
        "Claude Haiku 5.5": "endpoint",
        "gpt-6-luna emulation": "endpoint",
    }
    for model, d in sorted(
        decision.items(), key=lambda kv: kv[1]["base"]["latency_p50_ms"]
    ):
        b = d["base"]
        cost = b["cost_per_1k"]
        if cost is None:
            cost, mark = LIST_PRICE_PER_1K[model], "†"
        else:
            mark = ""
        place = where.get(model, "OpenRouter")
        lines.append(
            f"| {model} | {place} | {b['latency_p50_ms']:.0f} ms / {b['latency_p95_ms']:.0f} ms | ${cost:.4f}{mark} | {b['mean_input_tokens']:.0f} |"
        )
    lat = sam["latency"]
    for key, label in (
        ("vocab1_20_prompts_eval_m5", "SAM 3.1 vocab 1, 20 prompts, 168 eval frames"),
        (
            "vocab1_20_prompts_m4-run-20261018",
            "SAM 3.1 vocab 1, 20 prompts, M4, run frames, job 1 (quieter)",
        ),
        (
            "vocab1_20_prompts_m4-run-20261018-b",
            "SAM 3.1 vocab 1, 20 prompts, M4, run frames, job 2 (load up to 11)",
        ),
        (
            "vocab1_20_prompts_run_frames_m4_pooled",
            "SAM 3.1 vocab 1, 20 prompts, M4, both jobs pooled",
        ),
        (
            "vocab2_10_prompts_eval_m4",
            "SAM 3.1 vocab 2, 10 prompts, 168 eval frames, M4",
        ),
    ):
        v = lat[key]
        machine = "M5 MPS, partial early run" if key.endswith("eval_m5") else "M4 MPS"
        lines.append(
            f"| **{label}** | {machine} | {v['p50_s'] * 1000:.0f} ms / {v['p95_s'] * 1000:.0f} ms | $0 (about {3600 / v['p50_s']:.0f} frames per hour at p50) | n/a |"
        )
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    main()
