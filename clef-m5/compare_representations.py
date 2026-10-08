"""Phase 6 (cost side): latency and token cost of different question schemas on one frame."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from PIL import Image

from benchmark import DEFAULT_OBJECTIVE, parse_size
from minecraft_control import metrics
from minecraft_control.clef_runtime import ClefController
from minecraft_control.schema import BUNDLED_ACTIONS, MULTI_AXIS_QUESTIONS, bundled_questions


def schemas() -> dict[str, tuple[dict, bool]]:
    """name -> (questions, attach image)."""
    terse = {"action": {**bundled_questions()["action"], "criteria": {k: None for k in BUNDLED_ACTIONS}}}
    out = {
        "bundled": (bundled_questions(), True),
        "bundled_terse": (terse, True),
        "bundled_text_only": (bundled_questions(), False),
    }
    axes = list(MULTI_AXIS_QUESTIONS)
    for n in range(1, len(axes) + 1):
        out[f"multi_{n}_axes"] = ({a: MULTI_AXIS_QUESTIONS[a] for a in axes[:n]}, True)
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--image", required=True)
    parser.add_argument("--resize", type=parse_size)
    parser.add_argument("--objective", default=DEFAULT_OBJECTIVE)
    parser.add_argument("--warmup", type=int, default=2)
    parser.add_argument("--runs", type=int, default=10)
    parser.add_argument("--out", default="results/representations.json")
    args = parser.parse_args()

    clef = ClefController()
    image = Image.open(args.image).convert("RGB")
    if args.resize:
        image = image.resize(args.resize, Image.Resampling.LANCZOS)
    rows = {}
    for name, (questions, with_image) in schemas().items():
        frame = image if with_image else None
        for _ in range(args.warmup):
            clef.decide(image=frame, objective=args.objective, questions=questions)
        decisions = [clef.decide(image=frame, objective=args.objective, questions=questions) for _ in range(args.runs)]
        stats = metrics.latency_stats([d.latency_s for d in decisions])
        rows[name] = {
            "questions": list(questions),
            "image": with_image,
            "input_tokens": decisions[0].input_tokens,
            "p50_ms": stats["p50_ms"],
            "p95_ms": stats["p95_ms"],
            "choices": decisions[0].choices,
            "answers": decisions[0].answers,
        }
        print(f"{name:<18} tokens={decisions[0].input_tokens:<5} p50={stats['p50_ms']:.0f} ms "
              f"p95={stats['p95_ms']:.0f} ms choices={decisions[0].choices}")
    result = {"image": args.image, "image_size": list(image.size), "objective": args.objective, "rows": rows}
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
