"""Merge SAM 3.1 row files from several runs into one analysable directory.

    python -m sam3_baseline.merge --out <dir> --frames a/frames.jsonl b/frames.jsonl \
        --rows m5-mps=<run>/sam3.1-mps.jsonl m4-mps=<run>/sam3.1-mps.jsonl --meta <run>/sam3.1-mps.meta.json

Frames and rows are deduplicated by frame_id (first file wins), so list the preferred source first. Every row
keeps the device that produced it, because the detections of identical inputs match across devices but latency
does not.
"""

import argparse
import json
from collections import Counter
from pathlib import Path

DETECTOR = "sam3.1-mps"


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text().splitlines() if line]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--frames", type=Path, nargs="+", required=True)
    parser.add_argument("--rows", nargs="+", required=True, help="device=path pairs")
    parser.add_argument("--meta", type=Path, required=True, help="meta.json of the run whose vocabulary is analysed")
    args = parser.parse_args()

    frames = {r["frame_id"]: r for path in reversed(args.frames) for r in read_jsonl(path)}
    rows: dict[str, dict] = {}
    for pair in reversed(args.rows):
        device, path = pair.split("=", 1)
        rows.update({r["frame_id"]: {**r, "device": device} for r in read_jsonl(Path(path))})
    missing = sorted(set(rows) - set(frames))
    if missing:
        raise SystemExit(f"{len(missing)} rows without a frame, first {missing[0]}")
    frames = {i: frames[i] for i in frames if i in rows}

    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "frames.jsonl").write_text("".join(json.dumps(f) + "\n" for f in frames.values()))
    (args.out / f"{DETECTOR}.jsonl").write_text("".join(json.dumps(rows[i]) + "\n" for i in frames))
    meta = json.loads(args.meta.read_text())
    meta["merged_rows_by_device"] = dict(Counter(r["device"] for r in rows.values()))
    meta["merged_frames_by_source"] = dict(Counter(f["source"] for f in frames.values()))
    (args.out / f"{DETECTOR}.meta.json").write_text(json.dumps(meta, indent=1))
    print(meta["merged_rows_by_device"], meta["merged_frames_by_source"])


if __name__ == "__main__":
    main()
