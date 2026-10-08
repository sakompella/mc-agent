"""Phase 2: in-process latency + memory benchmark of one screenshot decision.

The model is loaded once; every timed call is ClefController.decide() -> clef_mlx systemone().
"""

from __future__ import annotations

import argparse
import json
import statistics
import threading
import time
from pathlib import Path

import psutil

from minecraft_control import metrics
from minecraft_control.schema import MULTI_AXIS_QUESTIONS, bundled_questions

PROCESS_START_EPOCH = psutil.Process().create_time()
REPO_ROOT = Path(__file__).resolve().parent
DEFAULT_OBJECTIVE = "Move along the visible path without colliding with obstacles."


class MemorySampler(threading.Thread):
    """Samples process footprint, swap and memory pressure about once per second."""

    def __init__(self, period_s: float = 1.0):
        super().__init__(daemon=True)
        self.period_s = period_s
        self.samples: list[dict] = []
        self._halt = threading.Event()

    def run(self) -> None:
        import mlx.core as mx

        pid = psutil.Process().pid
        started = time.perf_counter()
        while not self._halt.wait(self.period_s):
            self.samples.append({
                "t_s": round(time.perf_counter() - started, 2),
                "footprint_bytes": metrics._footprint_bytes(pid),
                "rss_bytes": psutil.Process(pid).memory_info().rss,
                "mlx_active_bytes": mx.get_active_memory(),
                "swap_used_bytes": metrics._swap_used_bytes(),
                "memory_free_percent": metrics._memory_free_percent(),
            })

    def stop(self) -> list[dict]:
        self._halt.set()
        self.join()
        return self.samples


def parse_size(text: str) -> tuple[int, int]:
    width, height = text.lower().split("x")
    return int(width), int(height)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--image", required=True)
    parser.add_argument("--resize", type=parse_size, help="resize the frame first, e.g. 640x360")
    parser.add_argument("--objective", default=DEFAULT_OBJECTIVE)
    parser.add_argument("--questions", choices=("bundled", "multi"), default="bundled")
    parser.add_argument("--warmup", type=int, default=5)
    parser.add_argument("--runs", type=int, default=50)
    parser.add_argument("--profile", type=int, default=5, help="extra stage-profiled calls after the timed runs")
    parser.add_argument("--out", default="results/latency.json")
    parser.add_argument("--system-out", default="results/system.json")
    args = parser.parse_args()

    from PIL import Image

    from minecraft_control.clef_runtime import ClefController

    memory = [metrics.memory_snapshot("before_model_load")]
    clef = ClefController()
    memory.append(metrics.memory_snapshot("after_model_load"))
    import mlx.core as mx

    load_peak = mx.get_peak_memory()
    Path(args.system_out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.system_out).write_text(json.dumps(metrics.system_info(clef.path, REPO_ROOT), indent=2))

    image = Image.open(args.image).convert("RGB")
    if args.resize:
        image = image.resize(args.resize, Image.Resampling.LANCZOS)
    questions = bundled_questions() if args.questions == "bundled" else MULTI_AXIS_QUESTIONS

    def decide():
        return clef.decide(image=image, objective=args.objective, questions=questions)

    first = decide()
    cold_startup_s = time.time() - PROCESS_START_EPOCH
    memory.append(metrics.memory_snapshot("after_first_decision"))
    warmup_s = [decide().latency_s for _ in range(args.warmup)]

    mx.reset_peak_memory()
    sampler = MemorySampler()
    sampler.start()
    decisions = []
    loop_started = time.perf_counter()
    for _ in range(args.runs):
        decisions.append(decide())
    loop_wall_s = time.perf_counter() - loop_started
    samples = sampler.stop()
    inference_peak = mx.get_peak_memory()
    memory.append(metrics.memory_snapshot("after_timed_runs"))

    stages = [clef.profile_stages(image=image, objective=args.objective, questions=questions) for _ in range(args.profile)]
    latencies = [d.latency_s for d in decisions]
    tenth = max(1, len(latencies) // 10)
    probabilities = [{q: a["probabilities"] for q, a in d.answers.items()} for d in decisions]
    result = {
        "image": args.image,
        "image_size": list(image.size),
        "objective": args.objective,
        "questions": args.questions,
        "input_tokens": first.input_tokens,
        "image_tokens": stages[0].image_tokens if stages else None,
        "image_grid_thw": stages[0].image_grid_thw if stages else None,
        "model_load_s": clef.load_s,
        "cold_startup_s": cold_startup_s,  # process launch -> model load -> first decision
        "first_decision_ms": first.latency_s * 1000,  # model loaded, first image decision (Metal warmup)
        "warmup_ms": [s * 1000 for s in warmup_s],
        "steady_state": metrics.latency_stats(latencies),
        "latencies_ms": [round(s * 1000, 2) for s in latencies],
        "back_to_back": {
            "runs": args.runs,
            "wall_s": loop_wall_s,
            "decision_updates_per_s": args.runs / loop_wall_s,
        },
        "drift": {
            "first_tenth_median_ms": statistics.median(latencies[:tenth]) * 1000,
            "last_tenth_median_ms": statistics.median(latencies[-tenth:]) * 1000,
        },
        "deterministic": all(p == probabilities[0] for p in probabilities),
        "choices": first.choices,
        "answers": first.answers,
        "stage_profile_ms": {
            name: statistics.median(getattr(s, name) for s in stages) * 1000
            for name in ("encode_s", "vision_s", "prefill_s", "head_s")
        } if stages else None,
        "memory": {
            "mlx_peak_during_load_bytes": load_peak,
            "mlx_peak_during_timed_runs_bytes": inference_peak,
            "snapshots": memory,
            "samples_during_timed_runs": samples,
        },
    }
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(result, indent=2))

    stats = result["steady_state"]
    peak_fp = max((s["footprint_bytes"] or 0) for s in samples) if samples else None
    print(f"{args.image} {image.size[0]}x{image.size[1]} {args.questions}: input_tokens={first.input_tokens} "
          f"image_tokens={result['image_tokens']}")
    print(f"load {clef.load_s:.1f} s | cold startup {cold_startup_s:.1f} s | first decision {first.latency_s * 1000:.0f} ms")
    print("steady: " + ", ".join(f"{k}={v:.1f}" for k, v in stats.items() if k.endswith("_ms")))
    print(f"back-to-back: {result['back_to_back']['decision_updates_per_s']:.2f} decision updates/s; "
          f"deterministic={result['deterministic']}; drift {result['drift']}")
    print(f"stages (median ms): {result['stage_profile_ms']}")
    print(f"mlx peak load {metrics.gib(load_peak)} GiB, timed runs {metrics.gib(inference_peak)} GiB; "
          f"peak footprint {metrics.gib(peak_fp)} GiB; swap {metrics.gib(memory[0]['swap_used_bytes'])} -> "
          f"{metrics.gib(memory[-1]['swap_used_bytes'])} GiB; free% {memory[0]['memory_free_percent']} -> "
          f"{memory[-1]['memory_free_percent']}")
    print(f"choices: {first.choices}")


if __name__ == "__main__":
    main()
