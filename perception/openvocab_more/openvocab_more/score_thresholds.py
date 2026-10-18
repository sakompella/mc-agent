"""eval/score.py with other confidence thresholds for the detector rows.

eval/detections.py scores a detector at 0.1, 0.3 and 0.5. YOLO-World confidences are mostly below 0.1, so those
thresholds can hide any ranking it has. This runs the same scorer, unchanged, at the thresholds given first:

    uv run python -m openvocab_more.score_thresholds 0.001 0.01 0.05 -- --manifest eval/perception-v2.jsonl \
        --detections <dir>/<detector>.jsonl --output scores.json

Run it from the repository root; rows must have been written with --threshold at or below the lowest one.
"""

import sys
from pathlib import Path

EVAL = Path("eval").resolve()


def main() -> None:
    separator = sys.argv.index("--")
    thresholds = tuple(float(t) for t in sys.argv[1:separator])
    sys.path.insert(0, str(EVAL))
    import detections
    import score

    # THRESHOLDS is a fixed-length tuple in eval/detections.py; setattr keeps the type checker out of it.
    setattr(detections, "THRESHOLDS", thresholds)
    sys.argv = ["score.py", *sys.argv[separator + 1 :]]
    score.main()


if __name__ == "__main__":
    main()
