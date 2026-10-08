"""Phase 4: same frame at several resolutions -> vision tokens, latency, memory, decision.

The Qwen image processor keeps the aspect ratio and only rounds each side to a multiple of
patch_size * merge_size = 32 px (within 65,536..16.7M pixels), so source resolution sets the
vision-token count directly. This script measures what that costs.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from PIL import Image

from benchmark import DEFAULT_OBJECTIVE, parse_size
from minecraft_control import metrics
from minecraft_control.clef_runtime import ClefController
from minecraft_control.schema import bundled_questions

SIZES = ("1280x720", "960x540", "640x360", "480x270", "320x180")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--image", required=True, help="source frame, ideally >= 1280x720")
    parser.add_argument("--objective", default=DEFAULT_OBJECTIVE)
    parser.add_argument("--sizes", nargs="+", default=list(SIZES))
    parser.add_argument("--warmup", type=int, default=3)
    parser.add_argument("--runs", type=int, default=20)
    parser.add_argument("--out", default="results/resolution.json")
    args = parser.parse_args()

    import mlx.core as mx

    clef = ClefController()
    source = Image.open(args.image).convert("RGB")
    questions = bundled_questions()
    rows = []
    for size in args.sizes:
        image = source.resize(parse_size(size), Image.Resampling.LANCZOS)

        def decide():
            return clef.decide(image=image, objective=args.objective, questions=questions)

        for _ in range(args.warmup):
            decide()
        mx.reset_peak_memory()
        decisions = [decide() for _ in range(args.runs)]
        peak = mx.get_peak_memory()
        stages = clef.profile_stages(image=image, objective=args.objective, questions=questions)
        stats = metrics.latency_stats([d.latency_s for d in decisions])
        grid = stages.image_grid_thw[0]
        answer = decisions[0].answers["action"]
        row = {
            "size": size,
            "processed_pixels": [grid[2] * 16, grid[1] * 16],  # what the vision tower actually sees
            "image_tokens": stages.image_tokens,
            "input_tokens": stages.input_tokens,
            "latency": stats,
            "stages_ms": {k: round(getattr(stages, k) * 1000, 1) for k in ("encode_s", "vision_s", "prefill_s", "head_s")},
            "mlx_peak_bytes": peak,
            "process_footprint_bytes": metrics.memory_snapshot(size)["process_footprint_bytes"],
            "choice": answer["choice"],
            "probabilities": answer["probabilities"],
        }
        rows.append(row)
        print(f"{size:>9} -> {row['processed_pixels'][0]}x{row['processed_pixels'][1]} px, "
              f"{row['image_tokens']} img tok, {row['input_tokens']} total | p50 {stats['p50_ms']:.0f} ms "
              f"p95 {stats['p95_ms']:.0f} ms | {stats['updates_per_s_at_p50']:.2f} upd/s | "
              f"mlx peak {metrics.gib(peak)} GiB | {answer['choice']} {answer['confidence']:.3f} | {row['stages_ms']}")
    result = {"source": args.image, "source_size": list(source.size), "objective": args.objective, "rows": rows}
    out = Path(args.out)
    existing = json.loads(out.read_text()) if out.exists() else {}
    existing[Path(args.image).stem] = result
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(existing, indent=2))


if __name__ == "__main__":
    main()
