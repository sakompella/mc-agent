#!/usr/bin/env python3
"""Make labeled contact sheets for human visual review, not model input."""

import json
import sys
from collections import defaultdict
from pathlib import Path
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parent
manifest = Path(sys.argv[1]) if len(sys.argv) > 1 else root / "manifest.jsonl"
cases = list(map(json.loads, manifest.read_text().splitlines()))
groups = defaultdict(list)
for case in cases:
    if "setting" in case:
        groups[f'{case["category"]}-{case["template"]}' if "template" in case else case["category"]].append(case)
(root / "contact_sheets").mkdir(exist_ok=True)
for category, cases in groups.items():
    for start in range(0, len(cases), 12):
        batch = cases[start : start + 12]
        sheet = Image.new("RGB", (4 * 320, 3 * 205), "white")
        draw = ImageDraw.Draw(sheet)
        for j, case in enumerate(batch):
            x, y = (j % 4) * 320, (j // 4) * 205
            with Image.open(root / case["image"]) as image:
                sheet.paste(image.resize((320, 180)), (x, y))
            labels = ";".join(
                q["id"] + "=" + "/".join(q["acceptable"])
                for q in case["questions"]
                if q["id"] != "action"
            )
            best = case["questions"][0].get("best_tuple")
            if best:
                labels = "best " + "+".join(p for p in best if p not in ("none", "no-jump"))
            draw.text((x, y + 180), case["id"] + " " + case["setting"], fill="black")
            draw.text((x, y + 192), labels, fill="black")
        sheet.save(
            root / "contact_sheets" / f"{category}-{start // 12}.jpg", quality=90
        )
