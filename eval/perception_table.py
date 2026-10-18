#!/usr/bin/env python3
"""Markdown tables of the perception questions for every model in a scores file: decision models (base run) and detectors.

`table` is the 168-scene table of DECISION_MODELS.md. `--v2` prints the tables of perception-v2 (issue #34) instead."""

import argparse
import json
from pathlib import Path

# Model -> (result file, backend) of the run in DECISION_MODELS.md section 2 whose base variant is the model's row.
BASE_RESULTS = {
    "Clef-Flash 4-bit (local MLX, M5)": ("minecraft_eval_final.jsonl", "local"),
    "OpenJev (Codiv)": ("openjev_eval.jsonl", "openjev"),
    "d1-3B (local MPS, M5)": ("d1_eval.jsonl", "d1-3b"),
    "d1-omni-600M (local MPS, M5)": ("d1_eval.jsonl", "d1-omni-600m"),
    "Clef-Flash (Cloudflare)": ("clef_cloud_flash_eval.jsonl", "clef_cloud_flash"),
    "Clef 27B (Cloudflare)": ("clef_cloud_27b_eval.jsonl", "clef_cloud_27b"),
    "Decider v1.1 (pplx-decider-v1.1-27b)": ("pplx_eval.jsonl", "pplx"),
    "Decider v1.2": ("pplx_v1_2_instinct_20261017_eval.jsonl", "pplx_v1_2"),
    "Decider Flash v1.2": ("pplx_flash_v1_2_instinct_20261017_eval.jsonl", "pplx_flash_v1_2"),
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
DETECTOR_NAMES = {
    "rfdetr-nano-mps": "RF-DETR Nano (COCO)",
    "rfdetr-small-mps": "RF-DETR Small (COCO)",
    "yoloe-26n-mps": "YOLOE-26n, vocabulary 1",
    "sam3.1-mps": "SAM 3.1, vocabulary 1",
    "sam3.1-vocab2-mps": "SAM 3.1, vocabulary 2 (tuned on these scenes)",
}
NA = "n/a"


def auroc_cell(entry):
    return f"{entry['auroc']:.2f} ± {entry['auroc_se']:.2f}"


def correct(report, question):
    recall = report["choices"].get(question, {}).get("recall")
    return sum(cell["correct"] for cell in recall.values()) if recall else None


def row(name, report):
    binary = report["binary"]
    hostile = binary.get("hostile_visible")
    recall = report["choices"].get("hazard", {}).get("recall")
    action = report["action"].get("accuracy")
    cells = [
        auroc_cell(hostile) if hostile else NA,
        auroc_cell(hostile["auroc_by_category"]["perception"]) if hostile else NA,
        f"{hostile['accuracy'] * 100:.0f}% / {hostile['tpr'] * 100:.0f}% / {hostile['tnr'] * 100:.0f}%" if hostile else NA,
        str(correct(report, "hazard")) if recall else NA,
        " / ".join(str(recall[c]["correct"]) for c in ("lava", "water", "cliff")) if recall else NA,
        auroc_cell(binary["lava_water"]) if "lava_water" in binary else NA,
        str(correct(report, "side")) if "side" in report["choices"] else NA,
        f"{action * 100:.1f}%" if action is not None else NA,
    ]
    return f"| {name} | " + " | ".join(cells) + " |"


def table(scores):
    models = {
        model: scores[f"{backend}/base"] for model, (_, backend) in BASE_RESULTS.items() if f"{backend}/base" in scores
    }
    by_hostile = sorted(models.items(), key=lambda kv: -kv[1]["binary"]["hostile_visible"]["auroc"])
    detectors = [
        (f"{DETECTOR_NAMES.get(backend, backend)}, conf ≥ {variant[1:]}", report)
        for key, report in scores.items()
        for backend, variant in [key.split("/")]
        if variant.startswith("@")
    ]
    lines = [
        "| Model | Hostile AUROC ± SE, 48 scenes † | Hostile AUROC ± SE, perception only 24 † | Hostile accuracy / TPR / TNR † | Hazard 3-way correct, of 24 | Lava / water / cliff correct, of 8 each | Lava or water AUROC ± SE, against cliff | Gold side right, of 24 | Action accuracy, 144 |",
        "|---|---|---|---|---|---|---|---|---|",
    ]
    return "\n".join(lines + [row(name, report) for name, report in [*by_hostile, *detectors]]) + "\n"


def v2_models(scores):
    """(name, report) of every decision model's base run by hostile AUROC, then no-image runs, then every detector threshold."""
    backend_names = {backend: name for name, (_, backend) in BASE_RESULTS.items()}
    decision, no_image, detectors = [], [], []
    for key, report in scores.items():
        backend, variant = key.split("/")
        if backend in backend_names and variant == "base":
            decision.append((backend_names[backend], report))
        elif backend in backend_names and variant == "base_no_image":
            no_image.append((f"{backend_names[backend]}, no image", report))
        elif variant.startswith("@"):
            detectors.append((f"{DETECTOR_NAMES.get(backend, backend)}, conf ≥ {variant[1:]}", report))
    decision.sort(key=lambda model: -model[1]["binary"]["hostile_visible"]["auroc"])
    return decision + no_image + detectors


def v2_row(name, report):
    binary = report["binary"]
    hostile, any_hazard = binary.get("hostile_visible"), binary.get("any_hazard")
    recall = report["choices"].get("hazard", {}).get("recall")
    safe = recall["none"]["n"] if recall else 0
    cells = [
        auroc_cell(hostile) if hostile else NA,
        f"{hostile['accuracy'] * 100:.0f}% / {hostile['tpr'] * 100:.0f}% / {hostile['tnr'] * 100:.0f}%" if hostile else NA,
        str(correct(report, "hazard")) if recall else NA,
        str(sum(cell["correct"] for choice, cell in recall.items() if choice != "none")) if recall else NA,
        f"{round(any_hazard['false_alarm_rate'] * safe)} ({any_hazard['false_alarm_rate'] * 100:.0f}%)" if any_hazard else NA,
        auroc_cell(any_hazard) if any_hazard else NA,
        auroc_cell(binary["lava_water"]) if "lava_water" in binary else NA,
    ]
    return f"| {name} | " + " | ".join(cells) + " |"


def v2_table(scores):
    """The perception-v2 results: hostile_visible on 96 scenes (36 yes), hazard on 96 (24 with a hazard, 72 with none)."""
    lines = [
        "| Model | Hostile AUROC ± SE, 96 scenes | Hostile accuracy / TPR / TNR | Hazard 3-way correct, of 96 | Of the 24 scenes with a hazard | False alarms, of 72 safe scenes | Any-hazard AUROC ± SE | Lava or water AUROC ± SE, against the rest |",
        "|---|---|---|---|---|---|---|---|",
    ]
    return "\n".join(lines + [v2_row(name, report) for name, report in v2_models(scores)]) + "\n"


def hostile_cell(report, category=None):
    hostile = report["binary"]["hostile_visible"]
    return auroc_cell(hostile["auroc_by_category"][category] if category else hostile)


def v2_comparison_table(scores, old_scores):
    """Hostile AUROC of each model on the 168-scene set (48 scenes, and its 24 perception scenes, which carry the
    objective prefix) next to perception-v2 (96 scenes, and the same 24 images with the shared objective)."""
    old = dict(v2_models(old_scores))
    lines = [
        "| Model | 168-scene set, 48 scenes | 168-scene set, the 24 perception scenes | perception-v2, 96 scenes | perception-v2, the same 24 images |",
        "|---|---|---|---|---|",
    ]
    for name, report in v2_models(scores):
        if name in old and "hostile_visible" in old[name]["binary"]:
            cells = [hostile_cell(old[name]), hostile_cell(old[name], "perception"), hostile_cell(report), hostile_cell(report, "perception")]
            lines.append(f"| {name} | " + " | ".join(cells) + " |")
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--scores", type=Path, required=True, help="score.py output with the models' base runs and the detector rows")
    parser.add_argument("--v2", action="store_true", help="print the perception-v2 tables; --scores is its score.py output")
    parser.add_argument("--old-scores", type=Path, help="with --v2: score.py output of the same models on the 168 scenes, for the comparison table")
    args = parser.parse_args()
    scores = json.loads(args.scores.read_text())
    if not args.v2:
        print(table(scores), end="")
        return
    print(v2_table(scores))
    if args.old_scores:
        print(v2_comparison_table(scores, json.loads(args.old_scores.read_text())), end="")


if __name__ == "__main__":
    main()
