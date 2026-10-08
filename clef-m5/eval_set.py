"""Phase 5/6: run Clef on a labeled screenshot set and score the chosen control.

Writes one entry per run tag into results/eval.json (other tags are kept).
"""

from __future__ import annotations

import argparse
import json
import statistics
from pathlib import Path

from PIL import Image

from benchmark import parse_size
from minecraft_control.clef_runtime import ClefController
from minecraft_control.schema import (
    BUNDLED_ACTIONS,
    MULTI_AXIS_QUESTIONS,
    bundled_questions,
    multi_axis_contradictions,
    multi_axis_to_bundled,
)

CHANCE = 1 / len(BUNDLED_ACTIONS)


def score_case(clef: ClefController, case: dict, image: Image.Image, mode: str) -> dict:
    questions = bundled_questions() if mode == "bundled" else MULTI_AXIS_QUESTIONS
    decision = clef.decide(image=image, objective=case["objective"], questions=questions)
    reasonable = set(case["reasonable_actions"])
    row = {
        "id": case["id"],
        "scenario": case["scenario"],
        "objective": case["objective"],
        "image_size": list(image.size),
        "reasonable_actions": case["reasonable_actions"],
        "latency_ms": round(decision.latency_s * 1000, 1),
        "input_tokens": decision.input_tokens,
    }
    if mode == "bundled":
        probabilities = decision.answers["action"]["probabilities"]
        chosen = decision.answers["action"]["choice"]
        row |= {
            "candidate_actions": list(BUNDLED_ACTIONS),
            "probabilities": probabilities,
            "reasonable_mass": round(sum(probabilities[a] for a in reasonable), 4),
        }
    else:
        chosen = multi_axis_to_bundled(decision.choices)
        row |= {
            "axis_choices": decision.choices,
            "axis_probabilities": {q: a["probabilities"] for q, a in decision.answers.items()},
            "contradictions": multi_axis_contradictions(decision.choices),
        }
    row["chosen"] = chosen
    row["passed"] = chosen in reasonable
    return row


def summarize(rows: list[dict], mode: str) -> dict:
    summary = {
        "cases": len(rows),
        "passed": sum(r["passed"] for r in rows),
        "accuracy": sum(r["passed"] for r in rows) / len(rows),
        # Expected accuracy of picking uniformly among the 9 bundled actions.
        "chance_accuracy": statistics.mean(len(r["reasonable_actions"]) * CHANCE for r in rows),
        "median_latency_ms": statistics.median(r["latency_ms"] for r in rows),
        "median_input_tokens": statistics.median(r["input_tokens"] for r in rows),
    }
    if mode == "bundled":
        summary["mean_reasonable_mass"] = statistics.mean(r["reasonable_mass"] for r in rows)
    else:
        summary["cases_with_contradictions"] = sum(bool(r["contradictions"]) for r in rows)
    return summary


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cases", default="eval/cases.json")
    parser.add_argument("--questions", choices=("bundled", "multi"), default="bundled")
    parser.add_argument("--resize", type=parse_size, help="resize every image first, e.g. 480x270")
    parser.add_argument("--tag", required=True)
    parser.add_argument("--out", default="results/eval.json")
    parser.add_argument("--clef", help=argparse.SUPPRESS)
    args = parser.parse_args()

    clef = ClefController()
    run(clef, args.cases, args.questions, args.resize, args.tag, args.out)


def run(clef: ClefController, cases_path: str, mode: str, resize, tag: str, out: str) -> dict:
    cases = json.loads(Path(cases_path).read_text())
    root = Path(cases_path).parent
    warm = Image.open(root / cases[0]["image"]).convert("RGB")
    clef.decide(image=warm, objective="warmup", questions=bundled_questions())  # Metal warmup, not scored
    rows = []
    for case in cases:
        image = Image.open(root / case["image"]).convert("RGB")
        if resize:
            image = image.resize(resize, Image.Resampling.LANCZOS)
        row = score_case(clef, case, image, mode)
        rows.append(row)
        mark = "PASS" if row["passed"] else "fail"
        print(f"{mark} {case['id']:<28} chose {row['chosen']:<14} ok={case['reasonable_actions']} "
              f"{row['latency_ms']:.0f} ms")
    result = {"cases_file": cases_path, "questions": mode, "resize": list(resize) if resize else None,
              "summary": summarize(rows, mode), "rows": rows}
    path = Path(out)
    existing = json.loads(path.read_text()) if path.exists() else {}
    existing[tag] = result
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(existing, indent=2))
    print(f"[{tag}] {json.dumps(result['summary'])}")
    return result


if __name__ == "__main__":
    main()
