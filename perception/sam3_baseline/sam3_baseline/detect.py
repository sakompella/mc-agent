"""Run zero-shot SAM 3.1 text prompts over eval and run frames.

    uv run python -m sam3_baseline.detect --checkpoint <sam3.1_multiplex.pt> --device mps --out <dir>

Same JSONL contract as perception/rfdetr_baseline and perception/zeroshot_baseline, so the
RF-DETR analyser reads it with --detector sam3.1-<device>:

    {"frame_id", "detector", "latency_ms", "encode_ms", "ground_ms",
     "detections": [{"cls", "name", "conf", "box", "mask_area"}]}

latency_ms is the warm wall time of one frame: image encode plus all prompts, PIL image in,
detections out. Disk decode and model load are excluded.
"""

import argparse
import json
import os
import platform
import time
from datetime import datetime
from pathlib import Path

import torch
from PIL import Image, ImageDraw

from sam3_baseline.frames import Frame, all_run_frames, eval_frames, repo_root, worktree_root
from sam3_baseline.model import Sam3Detector

DEFAULT_CLASSES = (
    "creeper,skeleton,zombie,spider,enderman,player,person,cow,pig,sheep,chicken,"
    "lava,water,cliff,gold block,diamond ore,chest,tree,flower,item"
)
WARMUP = 2


def load_frames(args) -> list[Frame]:
    if args.frames_file:
        rows = [json.loads(line) for line in args.frames_file.read_text().splitlines()]
        images = args.frames_file.parent / "images"
        frames = [Frame(**{**r, "path": str(images / Path(r["path"]).name)}) for r in rows]
    else:
        frames = eval_frames(worktree_root()) + all_run_frames(repo_root() / "logs/runs")
    if args.only_eval:
        frames = [f for f in frames if f.source == "eval"]
    return frames[: args.limit] if args.limit else frames


def draw_overlay(image: Image.Image, detections: list[dict], min_conf: float) -> Image.Image:
    canvas = image.copy()
    draw = ImageDraw.Draw(canvas)
    for det in detections:
        if det["conf"] < min_conf:
            continue
        strong = det["conf"] >= 0.5
        colour = (255, 40, 40) if strong else (255, 200, 0)
        draw.rectangle(det["box"], outline=colour, width=2 if strong else 1)
        draw.text((det["box"][0] + 2, det["box"][1] + 1), f"{det['name']} {det['conf']:.2f}", fill=colour)
    return canvas


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkpoint", help="local sam3.1_multiplex.pt (else downloaded from the HF hub)")
    parser.add_argument("--device", choices=["mps", "cpu"], default="mps")
    parser.add_argument("--classes", default=DEFAULT_CLASSES, help="comma-separated text prompts")
    parser.add_argument("--threshold", type=float, default=0.05)
    parser.add_argument("--prompt-batch", type=int, default=20, help="text prompts per grounding pass")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--tag", default="sam3.1", help="detector name prefix")
    parser.add_argument("--overlay-min-conf", type=float, default=0.3)
    parser.add_argument("--run-overlay-every", type=int, default=10, help="0 disables run overlays")
    parser.add_argument("--no-overlays", action="store_true")
    parser.add_argument("--only-eval", action="store_true")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--frames-file", type=Path, help="frames.jsonl staged next to an images/ directory")
    args = parser.parse_args()

    classes = [c for c in (s.strip() for s in args.classes.split(",")) if c]
    name = f"{args.tag}-{args.device}"
    args.out.mkdir(parents=True, exist_ok=True)
    frames = load_frames(args)
    (args.out / "frames.jsonl").write_text("".join(json.dumps(f.to_json()) + "\n" for f in frames))

    load_start = time.perf_counter()
    detector = Sam3Detector(args.checkpoint, args.device, args.prompt_batch, args.threshold)
    load_s = time.perf_counter() - load_start

    first = Image.open(frames[0].path).convert("RGB")
    for _ in range(WARMUP):
        detector.detect(first, classes)

    load_before = os.getloadavg()
    overlay_dir = args.out / "overlays" / name
    if not args.no_overlays:
        overlay_dir.mkdir(parents=True, exist_ok=True)
    with (args.out / f"{name}.jsonl").open("w") as sink:
        for n, frame in enumerate(frames):
            image = Image.open(frame.path).convert("RGB")
            start = time.perf_counter()
            dets, timing = detector.detect(image, classes)
            latency_ms = (time.perf_counter() - start) * 1000
            row = {
                "frame_id": frame.frame_id,
                "detector": name,
                "latency_ms": round(latency_ms, 2),
                "encode_ms": round(timing.encode_ms, 2),
                "ground_ms": round(timing.ground_ms, 2),
                "detections": dets,
            }
            sink.write(json.dumps(row) + "\n")
            sink.flush()
            wants_overlay = frame.source == "eval" or (
                args.run_overlay_every and (frame.index or 0) % args.run_overlay_every == 0
            )
            if not args.no_overlays and wants_overlay:
                draw_overlay(image, dets, args.overlay_min_conf).save(
                    overlay_dir / (frame.frame_id.replace("/", "_") + ".png")
                )
            if n % 50 == 0:
                print(f"{name} {n}/{len(frames)} {latency_ms:.0f} ms {len(dets)} dets", flush=True)

    (args.out / f"{name}.meta.json").write_text(
        json.dumps(
            {
                "detector": name,
                "classes": classes,
                "threshold": args.threshold,
                "prompt_batch": args.prompt_batch,
                "frames": len(frames),
                "load_s": round(load_s, 2),
                "warmup_frames": WARMUP,
                "loadavg_1_5_15_before": [round(v, 1) for v in load_before],
                "loadavg_1_5_15_after": [round(v, 1) for v in os.getloadavg()],
                "cpu_count": os.cpu_count(),
                "torch": torch.__version__,
                "machine": platform.platform(),
                "finished": datetime.now().isoformat(timespec="seconds"),
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
