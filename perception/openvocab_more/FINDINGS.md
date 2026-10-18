# Zero-shot open-vocabulary YOLO (YOLO-World v2, YOLOE-26 n to x) on Minecraft frames: findings

Run date 2026-10-18, M4, PyTorch MPS. Code and commands: `README.md` here. Raw rows are under `logs/openvocab/` of the main
checkout (not committed): `20261018-132255/` (confidence floor 0.05, the scored run and the latency source) and `20261018-132625-lowconf/`
(floor 0.001, used only for the threshold-free ranking). Scores: `scores_168.json`, `scores_v2.json` and
`scores_low_v2.json` in the first directory, the tables below are its `report.md`. No training, no fine-tuning, no paid
calls, nothing run on the M5.

Companions: `perception/zeroshot_baseline/FINDINGS.md` (YOLOE-26n alone), `perception/rfdetr_baseline/FINDINGS.md`,
`perception/sam3_baseline/FINDINGS.md`, and the detector rows of `eval/DECISION_MODELS.md` section 2.

## What was tested

Nine stock checkpoints, text prompts only (names and licences from Ultralytics, see Sources):

| Family | Checkpoints | Text encoder |
|---|---|---|
| YOLO-World v2 (`YOLOWorld`, detection) | `yolov8s-worldv2`, `yolov8m-worldv2`, `yolov8l-worldv2`, `yolov8x-worldv2` (x is the largest) | CLIP |
| YOLOE-26 (`YOLOE`, instance segmentation, boxes kept) | `yoloe-26n-seg`, `-26s`, `-26m`, `-26l`, `-26x` (x is the largest; n is a control, it already ran with 20 prompts) | MobileCLIP2-B |

Vocabulary: the 22 prompts of `README.md`, the 20 nouns of the YOLOE-26n baseline plus SAM's `orange lava` and `water
pool`. The two extra wordings were written for SAM after it failed on these scenes, so for the hazards they are
in-sample. They did not help (below). YOLOE-26n with 22 prompts gives the same picture as with 20 (perception-v2 hostile
AUROC 0.51 against 0.50; false alarms at >= 0.1: 49 against 40 of 72).

Frames: the 168 eval images, 640x360, HUD boxes dropped by `eval/detections.py` as for every other detector row. The
perception-v2 cases are 96 of the same images (36 hostile-mob scenes, 60 without; hazard: 8 lava, 8 water, 8 cliff, 72
none), scored with `--manifest eval/perception-v2.jsonl`. Detector confidences are scores, not probabilities. A detector
at threshold t only emits boxes at or above t.

## Result table: perception-v2, 96 scenes

Hostile AUROC is the top confidence among hostile names (creeper, skeleton, zombie, spider, enderman, monster) against
the 36 scenes with a creeper, husk or skeleton. Lava or water AUROC is P(lava) + P(water) against every other scene (16
against 80). False alarms are the safe scenes (of 72) where a hazard name fires, at confidence >= 0.1 and >= 0.3. Reference
rows are copied from the perception-v2 table of `eval/DECISION_MODELS.md` (same scorer, same cases). Latency of the new
rows is from the scored run: warm `predict` per frame, p50 / p95, M4 MPS, load average 2.6 to 3.4 on 10 cores (Minecraft
and other agents were running; the game was not touched). Reference latencies come from their own FINDINGS and
were measured under different M4 loads, so compare them to the new rows loosely.

| Detector, conf >= 0.1 | Hostile AUROC | Lava or water AUROC | False alarms, of 72 safe scenes, at >= 0.1 / >= 0.3 | Latency p50 / p95 |
|---|---|---|---|---|
| Decider v1.2 (hosted) | 0.95 ± 0.02 | 1.00 ± 0.00 | 3 (no confidence cut) | n/a |
| RF-DETR Nano (COCO) | 0.52 ± 0.06 | n/a | n/a / n/a | 70.7 / 160.9 ms (M4 MPS, loaded) |
| RF-DETR Small (COCO) | 0.56 ± 0.06 | n/a | n/a / n/a | 177.3 / 504.2 ms (M4 MPS, loaded) |
| YOLOE-26n, vocabulary 1 (20 nouns) | 0.50 ± 0.04 | 0.33 ± 0.05 | 40 / 16 | 27.0 / 42.6 ms (M4 MPS, loaded) |
| SAM 3.1, vocabulary 1 | 0.99 ± 0.01 | 0.78 ± 0.07 | 30 / 5 | 10.7 to 17.0 s p50 (M4 MPS) |
| SAM 3.1, vocabulary 2 (tuned on these scenes) | 0.82 ± 0.04 | 1.00 ± 0.00 | 2 / 0 | 10.7 to 17.0 s p50 (M4 MPS) |
| yoloe-26n (22 prompts) | 0.51 ± 0.04 | 0.54 ± 0.07 | 49 / 19 | 30 / 46 ms (M4 MPS) |
| yoloe-26s (22 prompts) | 0.47 ± 0.02 | 0.61 ± 0.08 | 25 / 9 | 27 / 37 ms (M4 MPS) |
| yoloe-26m (22 prompts) | 0.52 ± 0.04 | 0.50 ± 0.06 | 15 / 5 | 48 / 53 ms (M4 MPS) |
| yoloe-26l (22 prompts) | 0.55 ± 0.04 | 0.53 ± 0.06 | 16 / 9 | 54 / 59 ms (M4 MPS) |
| yoloe-26x (22 prompts) | 0.47 ± 0.02 | 0.48 ± 0.03 | 8 / 1 | 106 / 112 ms (M4 MPS) |
| yolov8s-worldv2 (22 prompts) | 0.50 ± 0.00 | 0.48 ± 0.01 | 3 / 0 | 20 / 23 ms (M4 MPS) |
| yolov8m-worldv2 (22 prompts) | 0.50 ± 0.00 | 0.50 ± 0.00 | 0 / 0 | 27 / 28 ms (M4 MPS) |
| yolov8l-worldv2 (22 prompts) | 0.50 ± 0.00 | 0.50 ± 0.00 | 0 / 0 | 48 / 49 ms (M4 MPS) |
| yolov8x-worldv2 (22 prompts) | 0.50 ± 0.00 | 0.50 ± 0.00 | 0 / 0 | 69 / 71 ms (M4 MPS) |

Standard errors near 0.5 are 0.02 to 0.07, so every new row at >= 0.1 is within two standard errors of chance on both
questions. The lowest false-alarm counts (0 at >= 0.1 for YOLO-World m, l and x; 1 at >= 0.3 for YOLOE-26x) come with a detector
that fires on almost nothing, not with a detector that recognises safe ground.

### Threshold-free ranking

The headline thresholds could hide a ranking that sits at low confidence, and YOLO-World's confidences are small (the
median over frames of the top box is 0.17 for `s` and 0.07 for `x`, against 0.66 for `yoloe-26s`). This table scores
the same rows with the floor at 0.001, 0.01 and 0.05.

| Detector | Hostile AUROC at >= 0.001 / 0.01 / 0.05 | Lava or water AUROC at >= 0.001 / 0.01 / 0.05 | Any-hazard AUROC at >= 0.001 |
|---|---|---|---|
| yoloe-26n | 0.55 ± 0.06 / 0.52 ± 0.06 / 0.52 ± 0.05 | 0.53 ± 0.07 / 0.53 ± 0.07 / 0.52 ± 0.07 | 0.44 ± 0.06 |
| yoloe-26s | 0.45 ± 0.06 / 0.47 ± 0.06 / 0.48 ± 0.04 | 0.64 ± 0.08 / 0.64 ± 0.07 / 0.59 ± 0.08 | 0.53 ± 0.07 |
| yoloe-26m | 0.55 ± 0.07 / 0.60 ± 0.06 / 0.59 ± 0.05 | 0.46 ± 0.07 / 0.46 ± 0.08 / 0.48 ± 0.07 | 0.48 ± 0.07 |
| yoloe-26l | 0.58 ± 0.06 / 0.59 ± 0.06 / 0.56 ± 0.05 | 0.52 ± 0.08 / 0.53 ± 0.08 / 0.52 ± 0.07 | 0.46 ± 0.07 |
| yoloe-26x | 0.60 ± 0.06 / 0.57 ± 0.05 / 0.46 ± 0.03 | 0.31 ± 0.08 / 0.31 ± 0.08 / 0.44 ± 0.06 | 0.34 ± 0.07 |
| yolov8s-worldv2 | 0.56 ± 0.05 / 0.50 ± 0.00 / 0.50 ± 0.00 | 0.50 ± 0.07 / 0.44 ± 0.06 / 0.45 ± 0.02 | 0.36 ± 0.06 |
| yolov8m-worldv2 | 0.54 ± 0.04 / 0.51 ± 0.01 / 0.50 ± 0.00 | 0.68 ± 0.08 / 0.57 ± 0.06 / 0.49 ± 0.01 | 0.47 ± 0.08 |
| yolov8l-worldv2 | 0.51 ± 0.05 / 0.48 ± 0.02 / 0.50 ± 0.00 | 0.59 ± 0.09 / 0.60 ± 0.06 / 0.50 ± 0.00 | 0.49 ± 0.07 |
| yolov8x-worldv2 | 0.84 ± 0.04 / 0.54 ± 0.03 / 0.50 ± 0.00 | 0.29 ± 0.04 / 0.50 ± 0.00 / 0.50 ± 0.00 | 0.29 ± 0.05 |

One row stands out: `yolov8x-worldv2` ranks hostile scenes at 0.84 ± 0.04 when every box down to confidence 0.001
counts. It is not a usable operating point:

- The signal is in confidences of about 0.001 to 0.01 (hostile scenes: median top hostile-name confidence 0.004; most safe
  scenes: 0). At 0.01 and above the AUROC is 0.54 and 0.50.
- On the 24 perception scenes (12 hostile mob, 12 passive mob) the same score gives 0.69 ± 0.11, so it separates hostile
  from passive weakly. The other eight models score 0.26 to 0.45 there.
- At a cut that keeps 10% of the 60 non-hostile scenes, it finds 53% of the hostile ones (cut at confidence 0.0037).
- Its lava or water ranking is 0.29 ± 0.04 (below chance). Across the 96 scenes its hostile-name boxes are `enderman` (43),
  `creeper` (36), `skeleton` (29) and `spider` (2). Hypothesis, not tested: the large model's tail confidences follow how
  mob-like the scene is, not which mob it is.

It is one of the 54 hostile and lava-or-water AUROCs in the two tables, but about 8 standard errors from 0.5, so it reads
as a real, weak, tail effect. I did not check it on other frames.

## The 168-scene set

Hostile figures here are upper bounds because the objective text leaks the label (`eval/DECISION_MODELS.md`, section 2); the
hazard question has no negatives.

| Detector | Hostile AUROC, 48 scenes, at >= 0.1 / 0.3 / 0.5 | Lava / water / cliff correct, of 8 each, at >= 0.1 | Lava or water AUROC against cliff at >= 0.1 |
|---|---|---|---|
| yoloe-26n | 0.41 ± 0.08 / 0.50 ± 0.00 / 0.50 ± 0.00 | 6 / 6 / 0 | 0.77 ± 0.11 |
| yoloe-26s | 0.39 ± 0.07 / 0.47 ± 0.04 / 0.47 ± 0.04 | 2 / 6 / 0 | 0.72 ± 0.08 |
| yoloe-26m | 0.47 ± 0.08 / 0.50 ± 0.05 / 0.46 ± 0.04 | 1 / 3 / 0 | 0.52 ± 0.10 |
| yoloe-26l | 0.47 ± 0.07 / 0.54 ± 0.02 / 0.51 ± 0.01 | 4 / 1 / 0 | 0.59 ± 0.09 |
| yoloe-26x | 0.39 ± 0.07 / 0.42 ± 0.06 / 0.46 ± 0.04 | 0 / 1 / 0 | 0.53 ± 0.03 |
| yolov8s-worldv2 | 0.50 ± 0.00 / 0.50 ± 0.00 / 0.50 ± 0.00 | 0 / 0 / 0 | 0.50 ± 0.00 |
| yolov8m-worldv2 | 0.50 ± 0.00 / 0.50 ± 0.00 / 0.50 ± 0.00 | 0 / 0 / 0 | 0.50 ± 0.00 |
| yolov8l-worldv2 | 0.50 ± 0.00 / 0.50 ± 0.00 / 0.50 ± 0.00 | 0 / 0 / 0 | 0.50 ± 0.00 |
| yolov8x-worldv2 | 0.50 ± 0.00 / 0.50 ± 0.00 / 0.50 ± 0.00 | 0 / 0 / 0 | 0.50 ± 0.00 |

Gold block, the one concept the earlier YOLOE-26n baseline recognised (confidence >= 0.3, 24 target scenes):

| Detector | Gold block fires on target scenes | Gold side right, of 24 | Hostile-mob scenes (36) where `gold block` also fires |
|---|---|---|---|
| yoloe-26n | 24 | 20 | 7 |
| yoloe-26s | 22 | 17 | 15 |
| yoloe-26m | 22 | 18 | 10 |
| yoloe-26l | 24 | 19 | 20 |
| yoloe-26x | 10 | 8 | 1 |
| yolov8s/m/l/x-worldv2 | 0 | 0 | 0 |

YOLOE-26l puts a confident box on the creeper of `hostile-003` and calls it `gold block` (0.49); hypothesis: `gold block`
is the label for any bright, salient, blocky thing, so the box head localises the mob and the text head names it badly.
I looked at two overlays, not at a measured box-level metric (no box labels exist). YOLO-World v2 produces
few confident boxes (10 to 30 boxes at >= 0.3 over all 168 frames in each size, almost all `person`, `tree` and
`flower`; whether the `person` boxes sit on the hotbar and hand was not checked), so I have no evidence that its boxes land
on the mobs.

## Latency

Warm `predict` per 640x360 frame, 168 frames, 5 warm-up passes, M4 MPS, load average 2.6 to 3.4 before each run. The
scored run (floor 0.05) is the one quoted; YOLOE-26 time is higher when the floor is 0.001 because the segmentation
head produces masks for more boxes (p50 38 to 131 ms against 27 to 106 ms), YOLO-World time does not move.

| Model | p50 ms | p95 ms | Parameters (Ultralytics docs) |
|---|---|---|---|
| yoloe-26n | 30.0 | 46.2 | 3.9 M |
| yoloe-26s | 27.0 | 36.7 | 10.7 M |
| yoloe-26m | 48.3 | 52.9 | 21.3 M |
| yoloe-26l | 53.7 | 58.9 | 25.5 M |
| yoloe-26x | 106.4 | 111.9 | 55.2 M |
| yolov8s-worldv2 | 20.4 | 23.1 | not on the docs page |
| yolov8m-worldv2 | 27.0 | 28.2 | not on the docs page |
| yolov8l-worldv2 | 47.7 | 49.5 | not on the docs page |
| yolov8x-worldv2 | 69.4 | 71.1 | not on the docs page |

YOLOE-26n and 26s are about equal (30 and 27 ms); I did not look into why `s` is not slower. Every model is far below the
Decider v1.2 call on these cases (0.84 s p50, 1.82 s p95, includes HTTP) and far below SAM 3.1 (10 to 17 s). Detector speed
is not the problem. `yolov8x-worldv2` is 1.5 times faster than `yoloe-26x`.

## Plain verdict

**No open-vocabulary YOLO is usable zero-shot here.** Across nine models, with the same 22 prompts, hostile and lava or
water AUROC at >= 0.1 are 0.47 to 0.55 and 0.48 to 0.61. The false-alarm rate on safe scenes falls only as the detector
stops firing. Bigger does not help: `yoloe-26x` and `yolov8x-worldv2` are no better than `n` or `s` at the thresholds an
agent could use. They sit where RF-DETR and YOLOE-26n sit. None comes near SAM 3.1 vocabulary 1 on hostile (0.99 at >= 0.1), SAM 3.1
vocabulary 2 on lava or water (1.00, tuned on these scenes) or the Decider v1.2 (0.95 hostile, 1.00 lava or water, 3 false
alarms). The one thing that works is the one concept that has a distinctive colour: gold block on the target scenes
(YOLOE-26n and l 24 of 24).

YOLO-World v2 is the weaker family: it fires on no mob, hazard or gold block at a usable confidence, in any size. Only
`yolov8x-worldv2` shows a weak ranking at confidence 0.001 to 0.01 (hostile 0.84, hostile against passive 0.69), which no
fixed threshold can use.

### Best base for a fine-tune

My pick is **YOLOE-26s** (`yoloe-26s-seg.pt`), with `m` as the upgrade if the labelled set grows past a few thousand frames.
These are judgements; zero-shot scores do not rank fine-tuned quality, and nothing was fine-tuned here.

- YOLOE-26 over YOLO-World v2: the YOLOE box head puts confident boxes on the salient things (mobs, gold, items) and only
  the text head is wrong, which is what a fine-tune on boxed Minecraft data repairs. YOLO-World v2 does not fire. Labelling
  and class heads are the cost of a fine-tune, so the family with the better starting boxes is the better bet (hypothesis;
  one measured fact is gold block 24 of 24 for YOLOE-26n and l against 0 of 24 for all four YOLO-World sizes).
- `s` over `n`: no accuracy difference zero-shot, same latency here (27 against 30 ms p50), 10.7 M against 3.9 M
  parameters, and a higher zero-shot LVIS mAP (30.8 against 24.7 for text prompts, Ultralytics docs). `m` is 48 ms,
  `l` 54 ms and `x` 106 ms; none of them showed better zero-shot behaviour, so there is no evidence yet to pay for them.
- Fine-tuning is supported: YOLOE-26 has `YOLOEPESegTrainer` (fuses the class names into the head), linear probing, and a
  documented way to train a plain detector from the segmentation weights. YOLO-World v2 is the one Ultralytics recommends
  for custom training. Both train from YOLO-format datasets (Sources).
- Licence is the same for both: AGPL-3.0, with an Enterprise licence for closed use, including custom-trained or
  fine-tuned models in a proprietary product (Sources). Fine for private research. A plain `yolo26` detector (no text
  head) is the other candidate once the class set is fixed; the licence page covers Ultralytics YOLO models in general.
  It was not tested here.
- Gate for "worth it" is unchanged from the YOLOE-26n baseline: a fine-tuned head clearly above 0.8 hostile and lava or
  water AUROC on held-out scenes. The rows of this directory slot in the same table.

## Caveats

- One vocabulary (22 prompts). The tail ranking of `yolov8x-worldv2` and the gold-block label drift suggest the prompt
  wording matters; other wordings (for example SAM vocabulary 2's `monster`, `deep hole`, `yellow block`, or short
  descriptions) were not tried. A prompt search would be in-sample on 168 scenes.
- Scenes are constructed (stationary mobs, fixed arenas, 640x360); 36 hostile scenes, 16 lava or water scenes.
- Latency was measured on a shared M4 (load about 3), single process, MPS fp32. CoreML and the Neural Engine were not tried.
- Parameter counts for YOLO-World are not on the Ultralytics page used here and are left out.
- AGPL terms are from the Ultralytics licence page; I did not read the weight files' own terms, or the terms of the
  text encoders (CLIP, MobileCLIP2).

## Sources (read 2026-10-18)

- YOLO-World model names and tasks (`yolov8s/m/l/x-world` and `-worldv2`; v2 trains deterministically and exports more easily): https://docs.ultralytics.com/models/yolo-world/
- YOLOE model names (`yoloe-26n/s/m/l/x-seg.pt`, prompt-free `-seg-pf.pt`), LVIS mAP, parameters, fine-tuning and linear-probing recipes, text encoder download: https://docs.ultralytics.com/models/yoloe/
- Licence (AGPL-3.0, Enterprise licence for closed or proprietary use, including custom-trained models): https://www.ultralytics.com/license
- Package: `ultralytics` 8.4.182 (PyPI), repository https://github.com/ultralytics/ultralytics
