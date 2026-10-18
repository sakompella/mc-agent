#!/usr/bin/env python3
"""Markdown table of the perception questions for every model in a scores file: decision models (base run) and detectors."""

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
        "| Model | Hostile AUROC ± SE, 48 scenes | Hostile AUROC ± SE, perception only 24 | Hostile accuracy / TPR / TNR | Hazard 3-way correct, of 24 | Lava / water / cliff correct, of 8 each | Lava or water AUROC ± SE, against cliff | Gold side right, of 24 | Action accuracy, 144 |",
        "|---|---|---|---|---|---|---|---|---|",
    ]
    return "\n".join(lines + [row(name, report) for name, report in [*by_hostile, *detectors]]) + "\n"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--scores", type=Path, required=True, help="score.py output with the models' base runs and the detector rows")
    print(table(json.loads(parser.parse_args().scores.read_text())), end="")


if __name__ == "__main__":
    main()
