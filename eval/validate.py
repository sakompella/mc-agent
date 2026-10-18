#!/usr/bin/env python3
"""Check manifest contracts and PNG dimensions without a game or model.

Usage: validate.py [MANIFEST]  (default manifest.jsonl; eval/manifest-combined-v1.jsonl also works)
"""

from collections import Counter
import json
from pathlib import Path
import struct
import sys

root = Path(__file__).resolve().parent
sys.path.insert(0, str(root.parent / "tools"))
from combined_geometry import TUPLES  # noqa: E402

manifest = Path(sys.argv[1]) if len(sys.argv) > 1 else root / "manifest.jsonl"
cases = [json.loads(line) for line in manifest.read_text().splitlines()]
assert len({c["id"] for c in cases}) == len(cases)
for case in cases:
    image = (root / case["image"]).read_bytes()
    assert image[:8] == b"\x89PNG\r\n\x1a\n", case["id"]
    assert struct.unpack(">II", image[16:24]) == (640, 360), case["id"]
    assert case["setting"] in ("natural", "arena")
    assert case["split"] in ("train", "hard")
    assert "observed_position" in case["provenance"], case["id"]
    assert len({q["id"] for q in case["questions"]}) == len(case["questions"])
    for question in case["questions"]:
        ids = [choice["id"] for choice in question["choices"]]
        assert len(set(ids)) == len(ids)
        assert set(question["acceptable"]) <= set(ids)
        if "acceptable_tuples" in question:
            # Tuple labels: a case may have no old action id, and then `acceptable` is empty.
            tuples = [tuple(t) for t in question["acceptable_tuples"]]
            assert tuples and len(set(tuples)) == len(tuples), case["id"]
            assert set(tuples) <= set(TUPLES) | {("handback", "not-movement"), ("handback", "ask-main")}, case["id"]
            assert tuple(question["best_tuple"]) in tuples, case["id"]
            assert question.get("best", "") in question["acceptable"] + [""], case["id"]
            continue
        assert question["acceptable"]
        assert question.get("best", question["acceptable"][0]) in question["acceptable"]
print("cases", len(cases), "categories", dict(Counter(c["category"] for c in cases)))
print(
    "settings",
    dict(Counter(c["setting"] for c in cases)),
    "splits",
    dict(Counter(c["split"] for c in cases)),
)
print(
    "image MB", round(sum((root / c["image"]).stat().st_size for c in cases) / 1e6, 2)
)
