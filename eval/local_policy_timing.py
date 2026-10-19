#!/usr/bin/env python3
"""Warm per-frame latency of the local backends, apart from the accuracy runs (concurrency one, one process).

Repeats decide() on a fixed cycle of eval images at their stored 640x360 size and, for timing only, upscaled to the
854x480 deployment size. Load and the first call are reported apart from the warm calls. Accuracy is not scored here.
The one-minute load average is recorded with every call, since the host may be shared.
"""

import argparse
import io
import json
import os
import statistics
import time
from pathlib import Path

from score import percentile


def resized(image_bytes, size):
    from PIL import Image

    with Image.open(io.BytesIO(image_bytes)) as opened:
        if opened.size == size:
            return image_bytes
        out = io.BytesIO()
        opened.convert("RGB").resize(size, Image.Resampling.BICUBIC).save(out, format="PNG")
        return out.getvalue()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend", choices=["qwen_logits", "decider_vision_logits", "scene_probe"], required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--variant", required=True)
    parser.add_argument("--calls", type=int, default=30)
    parser.add_argument("--size", default="640x360")
    parser.add_argument("--revision")
    parser.add_argument("--probe-dir", type=Path, default=Path("eval/models/scene-probe-v1"))
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    size = tuple(int(n) for n in args.size.split("x"))
    started = time.perf_counter()
    if args.backend == "qwen_logits":
        from local_choice_logits import ChoiceLogitSystemOne

        backend = ChoiceLogitSystemOne(args.revision)
    elif args.backend == "decider_vision_logits":
        from local_choice_logits import SlotLogitSystemOne

        backend = SlotLogitSystemOne(args.revision)
    else:
        from scene_probe import SceneProbeSystemOne

        backend = SceneProbeSystemOne(args.probe_dir)
    load_s = time.perf_counter() - started
    cases = [json.loads(line) for line in args.manifest.read_text().splitlines()]
    images = {c["id"]: resized((args.manifest.parent / c["image"]).read_bytes(), size) for c in cases}
    calls = []
    for n in range(args.calls + 1):
        case = cases[n % len(cases)]
        _, latency, _ = backend.decide(case, images[case["id"]], args.variant)
        calls.append({"id": case["id"], "latency_s": latency, "load1": os.getloadavg()[0]})
    warm = [c["latency_s"] for c in calls[1:]]
    summary = {
        "backend": args.backend,
        "variant": args.variant,
        "size": args.size,
        "threads": int(os.environ.get("OMP_NUM_THREADS", "0")) or None,
        "load_s": load_s,
        "first_call_s": calls[0]["latency_s"],
        "warm_calls": len(warm),
        "p50": percentile(warm, 0.5),
        "p95": percentile(warm, 0.95),
        "p99": percentile(warm, 0.99),
        "mean": statistics.fmean(warm),
        "load1_median": statistics.median(c["load1"] for c in calls),
        "cpu": next((row.split(":", 1)[1].strip() for row in Path("/proc/cpuinfo").read_text().splitlines() if row.startswith("model name")), None)
        if Path("/proc/cpuinfo").exists()
        else None,
        "calls": calls,
    }
    args.output.write_text(json.dumps(summary, indent=1) + "\n")
    print({k: v for k, v in summary.items() if k != "calls"})


if __name__ == "__main__":
    main()
