"""Phase 7: repeated frame -> Clef decision (-> bridge input) loop.

Sources: a folder of PNG screenshots (replay), or the live Clef Bridge on the M4 (--bridge).
With --act each decision is sent to the bridge: the chosen keys are held until the next decision.
Stage timings: frame fetch, Clef decision, input post. Keys are always released on exit.
"""

from __future__ import annotations

import argparse
import itertools
import json
import time
from collections.abc import Iterator
from pathlib import Path

from PIL import Image

from benchmark import parse_size
from minecraft_control import metrics
from minecraft_control.clef_runtime import ClefController
from minecraft_control.live import DEFAULT_TOKEN_FILE, YAW_STEP_DEG, Bridge, default_url, read_token
from minecraft_control.schema import bundled_questions

TARGET_RATES_HZ = (1, 2, 3, 5, 10)
SAVED_FRAMES = 6


def replay_frames(folder: Path) -> Iterator[tuple[str, Image.Image, float]]:
    paths = sorted(folder.glob("*.png"))
    if not paths:
        raise SystemExit(f"no PNG frames in {folder}")
    images = [(p.name, Image.open(p).convert("RGB")) for p in paths]
    for name, image in itertools.cycle(images):
        yield name, image, 0.0


def live_frames(bridge: Bridge, width: int, height: int) -> Iterator[tuple[str, Image.Image, float]]:
    for index in itertools.count():
        result = bridge.frame(width, height)
        yield f"live-{index:05d}-id{result.headers.get('X-Frame-Id', '?')}", result.image, result.fetch_s


def main() -> None:
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--frames", type=Path, help="folder of PNG screenshots to replay in a loop")
    source.add_argument("--bridge", nargs="?", const="default", help="live Clef Bridge URL (default: $CLEF_BRIDGE_URL or .bridge-url)")
    parser.add_argument("--token-file", type=Path, default=DEFAULT_TOKEN_FILE)
    parser.add_argument("--size", type=parse_size, default=(640, 360), help="live frame size WxH asked from the bridge")
    parser.add_argument("--objective", default="Explore the world on foot without taking damage.")
    parser.add_argument("--resize", type=parse_size, help="extra local resize (replay mode)")
    parser.add_argument("--duration", type=float, default=60.0, help="seconds to run")
    parser.add_argument("--rate", type=float, help="cap the loop at this many decision updates/s")
    parser.add_argument("--act", action="store_true", help="send each decision to the bridge /input")
    parser.add_argument("--yaw-step", type=float, default=YAW_STEP_DEG, help="degrees per forward_left/right")
    parser.add_argument("--log", default="results/loop.jsonl")
    parser.add_argument("--summary", default="results/loop_summary.json")
    parser.add_argument("--frames-out", type=Path, help="folder to save a few live frames")
    args = parser.parse_args()
    if args.bridge == "default":
        args.bridge = default_url()
    if args.act and not args.bridge:
        parser.error("--act needs --bridge")

    bridge = Bridge(args.bridge, read_token(args.token_file)) if args.bridge else None
    if bridge:
        print("bridge health:", json.dumps(bridge.health()), flush=True)
    clef = ClefController()
    frames = live_frames(bridge, *args.size) if bridge else replay_frames(args.frames)
    questions = bundled_questions()
    _, warm_image, _ = next(frames)
    clef.decide(image=warm_image, objective=args.objective, questions=questions)  # Metal warmup
    if args.frames_out:
        args.frames_out.mkdir(parents=True, exist_ok=True)

    log_path = Path(args.log)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    rows = []
    loop_started = time.perf_counter()
    try:
        with log_path.open("w") as log:
            while time.perf_counter() - loop_started < args.duration:
                cycle_started = time.perf_counter()
                frame_id, image, fetch_s = next(frames)
                if args.resize:
                    image = image.resize(args.resize, Image.Resampling.LANCZOS)
                decision_start = time.perf_counter()
                decision = clef.decide(image=image, objective=args.objective, questions=questions)
                decision_s = time.perf_counter() - decision_start
                answer = decision.answers["action"]
                post_s = 0.0
                if args.act:
                    post_started = time.perf_counter()
                    bridge.act(answer["choice"], args.yaw_step)
                    post_s = time.perf_counter() - post_started
                cycle_s = time.perf_counter() - cycle_started
                row = {
                    "timestamp": time.time(),
                    "frame_id": frame_id,
                    "t_s": round(time.perf_counter() - loop_started, 3),
                    "fetch_ms": round(fetch_s * 1000, 1),
                    "decision_ms": round(decision_s * 1000, 1),
                    "post_ms": round(post_s * 1000, 1),
                    "cycle_ms": round(cycle_s * 1000, 1),
                    "choice": answer["choice"],
                    "confidence": answer["confidence"],
                    "probabilities": answer["probabilities"],
                }
                rows.append(row)
                log.write(json.dumps(row) + "\n")
                if args.frames_out and len(rows) <= SAVED_FRAMES:
                    image.save(args.frames_out / f"{len(rows):02d}_{answer['choice']}.jpg", quality=90)
                print(f"{row['t_s']:7.2f}s fetch {row['fetch_ms']:6.1f} decide {row['decision_ms']:6.1f} "
                      f"post {row['post_ms']:5.1f} ms -> {answer['choice']:<13} {answer['confidence']:.2f}", flush=True)
                if args.rate:
                    time.sleep(max(0.0, 1 / args.rate - cycle_s))
    finally:
        if bridge:
            bridge.release_all()

    wall = time.perf_counter() - loop_started
    cycle_ms = [r["cycle_ms"] for r in rows]
    choices: dict[str, list[float]] = {}
    for r in rows:
        choices.setdefault(r["choice"], []).append(r["confidence"])
    summary = {
        "source": args.bridge or str(args.frames),
        "frame_size": list(args.size) if bridge else None,
        "acted": args.act,
        "rate_cap_hz": args.rate,
        "duration_s": round(wall, 2),
        "decisions": len(rows),
        "decisions_per_s": len(rows) / wall,
        "fetch_latency": metrics.latency_stats([r["fetch_ms"] / 1000 for r in rows]),
        "decision_latency": metrics.latency_stats([r["decision_ms"] / 1000 for r in rows]),
        "post_latency": metrics.latency_stats([r["post_ms"] / 1000 for r in rows]),
        "cycle_latency": metrics.latency_stats([c / 1000 for c in cycle_ms]),
        "choices": {k: {"count": len(v), "mean_confidence": sum(v) / len(v), "max_confidence": max(v)} for k, v in choices.items()},
        # A rate is sustainable when at least 95% of cycles fit in its period.
        "sustainable": {f"{hz}_hz": sum(c <= 1000 / hz for c in cycle_ms) / len(cycle_ms) >= 0.95 for hz in TARGET_RATES_HZ},
    }
    Path(args.summary).write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
