"""Run stock RF-DETR over eval and run frames and write one JSONL row per frame.

    uv run python -m rfdetr_baseline.detect --model nano --device mps --out <dir>

Detections are kept down to --threshold (default 0.05); analysis filters higher.
Latency is the warm wall time of model.predict(PIL image) in ms: resize,
normalise, forward, postprocess. Disk decode and model load are excluded.
"""

import argparse
import json
import os
import platform
import time
from dataclasses import replace
from datetime import datetime
from pathlib import Path

import numpy as np
import torch
from PIL import Image, ImageDraw
from rfdetr import RFDETRNano, RFDETRSmall
from rfdetr.assets.coco_classes import COCO_CLASSES

from rfdetr_baseline.frames import Frame, all_run_frames, eval_frames, repo_root, worktree_root

MODELS = {"nano": RFDETRNano, "small": RFDETRSmall}
WARMUP = 5


def sync(device: str) -> None:
    if device == "mps":
        torch.mps.synchronize()


def detections_json(d) -> list[dict]:
    order = np.argsort(-d.confidence)
    return [
        {
            "cls": int(d.class_id[i]),
            "name": COCO_CLASSES.get(int(d.class_id[i]), "?"),
            "conf": round(float(d.confidence[i]), 4),
            "box": [round(float(v), 1) for v in d.xyxy[i]],
        }
        for i in order
    ]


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


def load_frames(args) -> list[Frame]:
    if args.frames_file:
        rows = [json.loads(line) for line in args.frames_file.read_text().splitlines()]
        images = args.frames_file.parent / "images"
        staged = [replace(Frame(**r), path=str(images / Path(r["path"]).name)) for r in rows]
        return staged[: args.limit] if args.limit else staged
    frames = eval_frames(worktree_root()) + all_run_frames(repo_root() / "logs/runs")
    return frames[: args.limit] if args.limit else frames


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", choices=MODELS, required=True)
    parser.add_argument("--device", choices=["mps", "cpu"], default="mps")
    parser.add_argument("--threshold", type=float, default=0.05)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--overlay-min-conf", type=float, default=0.1)
    parser.add_argument("--run-overlay-every", type=int, default=10, help="0 disables run overlays")
    parser.add_argument("--no-overlays", action="store_true")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument(
        "--frames-file", type=Path, help="frames.jsonl staged next to an images/ directory (for another host)"
    )
    parser.add_argument("--weights-dir", type=Path, help="keep downloaded weights here instead of ~/.roboflow/models")
    args = parser.parse_args()

    name = f"rfdetr-{args.model}-{args.device}"
    args.out.mkdir(parents=True, exist_ok=True)
    frames = load_frames(args)
    (args.out / "frames.jsonl").write_text("".join(json.dumps(f.to_json()) + "\n" for f in frames))

    load_start = time.perf_counter()
    weights = {} if not args.weights_dir else {"pretrain_weights": str(args.weights_dir / f"rf-detr-{args.model}.pth")}
    model = MODELS[args.model](device=args.device, **weights)
    load_s = time.perf_counter() - load_start
    first = Image.open(frames[0].path).convert("RGB")
    for _ in range(WARMUP):
        model.predict(first, threshold=args.threshold, include_source_image=False)
    sync(args.device)

    load_before = os.getloadavg()
    overlay_dir = args.out / "overlays" / name
    if not args.no_overlays:
        overlay_dir.mkdir(parents=True, exist_ok=True)
    results = args.out / f"{name}.jsonl"
    with results.open("w") as sink:
        for n, frame in enumerate(frames):
            image = Image.open(frame.path).convert("RGB")
            sync(args.device)
            start = time.perf_counter()
            d = model.predict(image, threshold=args.threshold, include_source_image=False)
            sync(args.device)
            latency_ms = (time.perf_counter() - start) * 1000
            dets = detections_json(d)
            sink.write(
                json.dumps(
                    {
                        "frame_id": frame.frame_id,
                        "detector": name,
                        "latency_ms": round(latency_ms, 2),
                        "detections": dets,
                    }
                )
                + "\n"
            )
            wants_overlay = frame.source == "eval" or (
                args.run_overlay_every and (frame.index or 0) % args.run_overlay_every == 0
            )
            if not args.no_overlays and wants_overlay:
                draw_overlay(image, dets, args.overlay_min_conf).save(
                    overlay_dir / (frame.frame_id.replace("/", "_") + ".png")
                )
            if n % 200 == 0:
                print(f"{name} {n}/{len(frames)} {latency_ms:.1f} ms", flush=True)

    (args.out / f"{name}.meta.json").write_text(
        json.dumps(
            {
                "detector": name,
                "threshold": args.threshold,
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
