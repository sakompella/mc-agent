"""Crop sheets of what each detected class actually looks like.

    uv run python -m rfdetr_baseline.montage <run dir> rfdetr-nano-mps [--min-conf 0.5]

One PNG per class under <dir>/montages/<detector>/, highest-confidence crops first,
one crop per frame so a single scene does not fill the sheet.
"""

import argparse
import json
from collections import defaultdict
from pathlib import Path

from PIL import Image, ImageDraw

from rfdetr_baseline.analyze import dedupe, in_hud, load_jsonl

CELL = 112
COLUMNS = 8
ROWS = 4


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("detector")
    parser.add_argument("--min-conf", type=float, default=0.5)
    parser.add_argument("--classes", type=int, default=12)
    parser.add_argument("--mask-hud", action="store_true")
    args = parser.parse_args()

    paths = {f["frame_id"]: f["path"] for f in load_jsonl(args.out_dir / "frames.jsonl")}
    crops: dict[str, list[tuple[float, str, list[float]]]] = defaultdict(list)
    for row in load_jsonl(args.out_dir / f"{args.detector}.jsonl"):
        best: dict[str, dict] = {}
        for det in dedupe(row["detections"]):
            if det["conf"] >= args.min_conf and det["name"] not in best and not (args.mask_hud and in_hud(det["box"])):
                best[det["name"]] = det
        for name, det in best.items():
            crops[name].append((det["conf"], row["frame_id"], det["box"]))

    target = args.out_dir / "montages" / (args.detector + ("-hudmask" if args.mask_hud else ""))
    target.mkdir(parents=True, exist_ok=True)
    ranked = sorted(crops.items(), key=lambda kv: -len(kv[1]))[: args.classes]
    for name, items in ranked:
        sheet = Image.new("RGB", (COLUMNS * CELL, ROWS * CELL), (24, 24, 24))
        for n, (conf, frame_id, box) in enumerate(sorted(items, reverse=True)[: COLUMNS * ROWS]):
            image = Image.open(paths[frame_id]).convert("RGB")
            pad = 6
            region = (
                max(0, box[0] - pad),
                max(0, box[1] - pad),
                min(image.width, box[2] + pad),
                min(image.height, box[3] + pad),
            )
            crop = image.crop((int(region[0]), int(region[1]), int(region[2]), int(region[3])))
            crop.thumbnail((CELL - 2, CELL - 2))
            x, y = (n % COLUMNS) * CELL, (n // COLUMNS) * CELL
            sheet.paste(crop, (x + 1, y + 1))
            ImageDraw.Draw(sheet).text((x + 3, y + 3), f"{conf:.2f}", fill=(255, 255, 0))
        sheet.save(target / f"{name.replace(' ', '_')}.png")
        print(f"{name}: {len(items)} frames")
    (target / "index.json").write_text(json.dumps({n: len(i) for n, i in ranked}, indent=1))


if __name__ == "__main__":
    main()
