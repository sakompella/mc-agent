# Zero-shot open-vocabulary YOLO baselines (YOLO-World v2, YOLOE-26)

Status: the detector direction was dropped on 2026-10-18. The agent gets entities from the mod's entities-in-view read and hazards from the height grid, with no detector training or fine-tuning. This benchmark stays as a dated reference; its scored rows are in `eval/DECISION_MODELS.md` section 2.

Throwaway benchmark: Ultralytics YOLO-World v2 (s, m, l, x) and YOLOE-26 (n, s, m, l, x), text-prompted, no
fine-tuning, on the 168 eval images. The perception-v2 cases (`eval/perception-v2.jsonl`) reuse those images, so one
run scores both case sets. Results are in `FINDINGS.md`. Companion to `perception/rfdetr_baseline/` and `perception/sam3_baseline/`, and to an earlier YOLOE-26n run (`perception/zeroshot_baseline/`, which is not in git).

Own uv environment (ultralytics 8.4.182, torch 2.14.1, Python 3.14). Nothing is installed into other environments.
Weights are not committed. They and the text encoders (CLIP ViT-B/32 for YOLO-World, MobileCLIP2-B for YOLOE) are
downloaded on first use into `--weights-dir`.

Licence: Ultralytics YOLO models are AGPL-3.0, with an Enterprise licence for closed use (https://www.ultralytics.com/license).
Fine for internal evaluation.

## Run

From this directory. Logs go under `logs/openvocab/` of the main checkout (gitignored).

```sh
LOGS=~/repos/projects/mc-agent-tampering/logs/openvocab
OUT=$LOGS/$(date +%Y%m%d-%H%M%S)
uv run python -m openvocab_more.detect --device mps --out $OUT --weights-dir $LOGS/weights \
  --models yoloe-26n yoloe-26s yoloe-26m yoloe-26l yoloe-26x \
           yolov8s-worldv2 yolov8m-worldv2 yolov8l-worldv2 yolov8x-worldv2
# the same with --threshold 0.001 into a second directory ($LOW) keeps the whole confidence range
```

Score from the repository root (`eval/DECISION_MODELS.md` section 2 has the scorer's own commands). The detector name
is the file stem, `<model>-mps`; `eval/detections.py` maps class names to questions and needs no change, because the
prompts hold its names (`creeper`, `skeleton`, `zombie`, `spider`, `enderman`, `lava`, `orange lava`, `water`,
`water pool`, `cliff`, `gold block`).

```sh
python3 eval/score.py --detections $OUT/*-mps.jsonl --output $OUT/scores_168.json
python3 eval/score.py --manifest eval/perception-v2.jsonl --detections $OUT/*-mps.jsonl --output $OUT/scores_v2.json
PYTHONPATH=perception/openvocab_more uv run --project perception/openvocab_more python -m openvocab_more.score_thresholds \
  0.001 0.01 0.05 -- --manifest eval/perception-v2.jsonl --detections $LOW/*-mps.jsonl --output $OUT/scores_low_v2.json
PYTHONPATH=perception/openvocab_more uv run --project perception/openvocab_more python -m openvocab_more.report --run $OUT --low $OUT
```

## Vocabulary

22 prompts, given to the model verbatim: the 20 nouns of that YOLOE-26n run (creeper, skeleton, zombie,
spider, enderman, player, person, cow, pig, sheep, chicken, lava, water, cliff, gold block, diamond ore, chest, tree,
flower, item) plus the two wordings SAM 3.1 vocabulary 2 added for the hazards, `orange lava` and `water pool`.
Override with `--classes`.

## Output (per run directory)

`frames.jsonl`, `<model>-mps.jsonl` (`frame_id`, `detector`, `latency_ms`, `detections` with `cls`, `name`, `conf`,
`box`), `<model>-mps.meta.json` (classes, threshold, load average before and after, torch version).

## Method notes

- Latency is the warm wall time of `model.predict(PIL image)`: resize, normalise, forward, postprocess; five warm-up
  passes, load time and disk decode excluded, MPS synchronised before and after. YOLOE-26 checkpoints are
  segmentation models, so their time includes the mask head.
- Frames are 640x360; both families letterbox to 640. Boxes are scaled back to source pixels.
- YOLO-World: `YOLOWorld("<model>.pt").set_classes(names)`. YOLOE: `model.set_classes(names, model.get_text_pe(names))`
  on `<model>-seg.pt`.
- `frames.py` is copied from `perception/rfdetr_baseline/rfdetr_baseline/frames.py`; keep the copies in step.
