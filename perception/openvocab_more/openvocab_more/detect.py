"""Zero-shot open-vocabulary detectors (YOLO-World v2, YOLOE-26) over the 168 eval frames.

    uv run python -m openvocab_more.detect --models yolov8s-worldv2 yoloe-26s --device mps --out <dir>

No training: the class list is a text prompt (--classes), embedded by the model's own text encoder. Output is the
JSONL contract that eval/score.py reads with `--detections <dir>/<detector>.jsonl`:

    {"frame_id", "detector", "latency_ms", "detections": [{"cls", "name", "conf", "box"}]}

The perception-v2 cases use the same images, so one run over the 168 frames scores both case sets.
Latency is the warm wall time of one model.predict(PIL image) in ms: resize, normalise, forward, postprocess.
Disk decode and model load are excluded.

Adapted from perception/zeroshot_baseline/zeroshot_baseline/detect.py.
"""

import argparse
import gc
import json
import os
import platform
import time
from datetime import datetime
from pathlib import Path

import numpy as np
import torch
from PIL import Image
from ultralytics import YOLOE, YOLOWorld

from openvocab_more.frames import eval_frames, worktree_root

YOLO_WORLD = ("yolov8s-worldv2", "yolov8m-worldv2", "yolov8l-worldv2", "yolov8x-worldv2")
YOLOE_26 = ("yoloe-26n", "yoloe-26s", "yoloe-26m", "yoloe-26l", "yoloe-26x")
MODELS = YOLO_WORLD + YOLOE_26
# The 20 nouns of perception/zeroshot_baseline plus the two wordings SAM 3.1 vocabulary 2 added for the hazards.
# eval/detections.py maps 'orange lava' to lava and 'water pool' to water.
DEFAULT_CLASSES = (
    "creeper,skeleton,zombie,spider,enderman,player,person,cow,pig,sheep,chicken,"
    "lava,water,cliff,gold block,diamond ore,chest,tree,flower,item,orange lava,water pool"
)
WARMUP = 5


def sync(device: str) -> None:
    if device == "mps":
        torch.mps.synchronize()


def load_model(name: str, classes: list[str], weights_dir: Path):
    if name in YOLO_WORLD:
        model = YOLOWorld(str(weights_dir / f"{name}.pt"))
        model.set_classes(classes)
    else:
        model = YOLOE(str(weights_dir / f"{name}-seg.pt"), task="segment")
        model.set_classes(classes, model.get_text_pe(classes))
    return model


def detections_json(result) -> list[dict]:
    boxes = result.boxes
    if boxes is None or len(boxes) == 0:
        return []
    conf = boxes.conf.cpu().numpy()
    cls = boxes.cls.cpu().numpy().astype(int)
    xyxy = boxes.xyxy.cpu().numpy()
    order = np.argsort(-conf)
    return [
        {
            "cls": int(cls[i]),
            "name": str(result.names[int(cls[i])]),
            "conf": round(float(conf[i]), 4),
            "box": [round(float(v), 1) for v in xyxy[i]],
        }
        for i in order
    ]


def run_model(model_name: str, args, classes: list[str], frames) -> None:
    name = f"{model_name}-{args.device}"
    load_start = time.perf_counter()
    model = load_model(model_name, classes, args.weights_dir)
    load_s = time.perf_counter() - load_start

    first = Image.open(frames[0].path).convert("RGB")
    for _ in range(WARMUP):
        model.predict(first, conf=args.threshold, device=args.device, verbose=False)
    sync(args.device)

    load_before = os.getloadavg()
    with (args.out / f"{name}.jsonl").open("w") as sink:
        for n, frame in enumerate(frames):
            image = Image.open(frame.path).convert("RGB")
            sync(args.device)
            start = time.perf_counter()
            result = model.predict(image, conf=args.threshold, device=args.device, verbose=False)[0]
            sync(args.device)
            latency_ms = (time.perf_counter() - start) * 1000
            row = {
                "frame_id": frame.frame_id,
                "detector": name,
                "latency_ms": round(latency_ms, 2),
                "detections": detections_json(result),
            }
            sink.write(json.dumps(row) + "\n")
            if n % 50 == 0:
                print(f"{name} {n}/{len(frames)} {latency_ms:.1f} ms", flush=True)

    (args.out / f"{name}.meta.json").write_text(
        json.dumps(
            {
                "detector": name,
                "classes": classes,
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
    del model
    gc.collect()
    if args.device == "mps":
        torch.mps.empty_cache()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--models", choices=MODELS, nargs="+", required=True)
    parser.add_argument("--device", choices=["mps", "cpu"], default="mps")
    parser.add_argument("--classes", default=DEFAULT_CLASSES, help="comma-separated text prompts")
    parser.add_argument("--threshold", type=float, default=0.05)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--weights-dir", type=Path, required=True, help="weights and the text encoder live here")
    parser.add_argument("--limit", type=int, default=0)
    args = parser.parse_args()

    classes = [c for c in (s.strip() for s in args.classes.split(",")) if c]
    args.out = args.out.resolve()
    args.weights_dir = args.weights_dir.resolve()
    args.out.mkdir(parents=True, exist_ok=True)
    args.weights_dir.mkdir(parents=True, exist_ok=True)
    frames = eval_frames(worktree_root())
    frames = frames[: args.limit] if args.limit else frames
    (args.out / "frames.jsonl").write_text("".join(json.dumps(f.to_json()) + "\n" for f in frames))
    # Ultralytics downloads the MobileCLIP2 text encoder into the working directory.
    os.chdir(args.weights_dir)
    for model_name in args.models:
        run_model(model_name, args, classes, frames)


if __name__ == "__main__":
    main()
