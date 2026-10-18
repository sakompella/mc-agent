"""Markdown tables for the open-vocabulary YOLO baselines, from stored score files and detector rows.

    uv run python -m openvocab_more.report --run <dir> --low <dir>

<dir>/scores_v2.json and <dir>/scores_168.json come from eval/score.py (thresholds 0.1, 0.3, 0.5) and
<low>/scores_low_v2.json from openvocab_more.score_thresholds (0.001, 0.01, 0.05); README.md has the commands.
Reference rows are read from eval/results/scores_20261018_perception_v2.json, so they equal the perception-v2 table
of eval/DECISION_MODELS.md.
"""

import argparse
import json
from pathlib import Path

import numpy as np

MODELS = (
    "yoloe-26n",
    "yoloe-26s",
    "yoloe-26m",
    "yoloe-26l",
    "yoloe-26x",
    "yolov8s-worldv2",
    "yolov8m-worldv2",
    "yolov8l-worldv2",
    "yolov8x-worldv2",
)
# Reference rows: key in scores_20261018_perception_v2.json, label, latency text and where it comes from.
REFERENCES = (
    (
        "pplx_v1_2/base",
        "Decider v1.2 (hosted)",
        "n/a",
        "840 / 1820 ms per call incl. HTTP (96 base calls of pplx_v1_2_perception_v2_eval.jsonl)",
    ),
    (
        "rfdetr-nano-mps/@{t}",
        "RF-DETR Nano (COCO)",
        "70.7 / 160.9 ms (M4 MPS, loaded)",
        "perception/rfdetr_baseline/FINDINGS.md",
    ),
    (
        "rfdetr-small-mps/@{t}",
        "RF-DETR Small (COCO)",
        "177.3 / 504.2 ms (M4 MPS, loaded)",
        "perception/rfdetr_baseline/FINDINGS.md",
    ),
    (
        "yoloe-26n-mps/@{t}",
        "YOLOE-26n, vocabulary 1 (20 nouns)",
        "27.0 / 42.6 ms (M4 MPS, loaded)",
        "perception/zeroshot_baseline/FINDINGS.md",
    ),
    ("sam3.1-mps/@{t}", "SAM 3.1, vocabulary 1", "10.7 to 17.0 s p50 (M4 MPS)", "perception/sam3_baseline/FINDINGS.md"),
    (
        "sam3.1-vocab2-mps/@{t}",
        "SAM 3.1, vocabulary 2 (tuned on these scenes)",
        "10.7 to 17.0 s p50 (M4 MPS)",
        "perception/sam3_baseline/FINDINGS.md",
    ),
)


def auroc(entry):
    return f"{entry['auroc']:.2f} ± {entry['auroc_se']:.2f}" if entry else "n/a"


def false_alarms(report):
    hazard = report["choices"].get("hazard")
    return 72 - hazard["recall"]["none"]["correct"] if hazard else "n/a"


def latency(run: Path, model: str) -> tuple[float, float]:
    values = [json.loads(line)["latency_ms"] for line in (run / f"{model}-mps.jsonl").read_text().splitlines()]
    return float(np.percentile(values, 50)), float(np.percentile(values, 95))


def headline(run: Path, reference, v2) -> list[str]:
    lines = [
        "| Detector, conf >= 0.1 | Hostile AUROC | Lava or water AUROC | False alarms, of 72 safe scenes, at >= 0.1 / >= 0.3 | Latency p50 / p95 |",
        "|---|---|---|---|---|",
    ]
    for key, label, lat, _ in REFERENCES:
        report = reference[key.format(t=0.1)]
        binary = report["binary"]
        if "{t}" in key:
            alarms = f"{false_alarms(report)} / {false_alarms(reference[key.format(t=0.3)])}"
        else:
            alarms = f"{false_alarms(report)} (no confidence cut)"
        lines.append(
            f"| {label} | {auroc(binary['hostile_visible'])} | {auroc(binary.get('lava_water'))} | {alarms} | {lat} |"
        )
    for model in MODELS:
        report = v2[f"{model}-mps/@0.1"]
        binary = report["binary"]
        p50, p95 = latency(run, model)
        alarms = f"{false_alarms(report)} / {false_alarms(v2[f'{model}-mps/@0.3'])}"
        lines.append(
            f"| {model} (22 prompts) | {auroc(binary['hostile_visible'])} | {auroc(binary['lava_water'])} | {alarms} "
            f"| {p50:.0f} / {p95:.0f} ms (M4 MPS) |"
        )
    return lines


def ranking(low) -> list[str]:
    lines = [
        "| Detector | Hostile AUROC at >= 0.001 / 0.01 / 0.05 | Lava or water AUROC at >= 0.001 / 0.01 / 0.05 | Any-hazard AUROC at >= 0.001 |",
        "|---|---|---|---|",
    ]
    for model in MODELS:
        cells = [low[f"{model}-mps/@{t}"]["binary"] for t in (0.001, 0.01, 0.05)]
        lines.append(
            f"| {model} | {' / '.join(auroc(c['hostile_visible']) for c in cells)} "
            f"| {' / '.join(auroc(c['lava_water']) for c in cells)} | {auroc(cells[0]['any_hazard'])} |"
        )
    return lines


def old_set(s168) -> list[str]:
    lines = [
        "| Detector | Hostile AUROC, 48 scenes, at >= 0.1 / 0.3 / 0.5 | Lava / water / cliff correct, of 8 each, at >= 0.1 | Lava or water AUROC against cliff at >= 0.1 |",
        "|---|---|---|---|",
    ]
    for model in MODELS:
        reports = [s168[f"{model}-mps/@{t}"] for t in (0.1, 0.3, 0.5)]
        recall = reports[0]["choices"]["hazard"]["recall"]
        lines.append(
            f"| {model} | {' / '.join(auroc(r['binary']['hostile_visible']) for r in reports)} "
            f"| {recall['lava']['correct']} / {recall['water']['correct']} / {recall['cliff']['correct']} "
            f"| {auroc(reports[0]['binary']['lava_water'])} |"
        )
    return lines


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run", type=Path, required=True)
    parser.add_argument("--low", type=Path, required=True)
    parser.add_argument("--reference", type=Path, default=Path("eval/results/scores_20261018_perception_v2.json"))
    args = parser.parse_args()
    reference = json.loads(args.reference.read_text())
    v2 = json.loads((args.run / "scores_v2.json").read_text())
    s168 = json.loads((args.run / "scores_168.json").read_text())
    low = json.loads((args.low / "scores_low_v2.json").read_text())
    for title, lines in (
        ("perception-v2, 96 scenes", headline(args.run, reference, v2)),
        ("perception-v2, threshold-free ranking", ranking(low)),
        ("168-scene set", old_set(s168)),
    ):
        print(f"### {title}\n")
        print("\n".join(lines) + "\n")


if __name__ == "__main__":
    main()
