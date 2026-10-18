# Stock RF-DETR on Minecraft frames: baseline findings

Run date 2026-10-16. Code: this directory (README.md). A local copy sits at `_research/rfdetr_baseline.md`, which the repo's .gitignore excludes. Raw output and overlays are under `logs/rfdetr/` in the main checkout (not committed):

- `20261016-010906/`: M4 run. Nano and Small on MPS, Nano on CPU, 2275 frames each (168 eval + 2107 run frames). `analysis.json`, `analysis_hudmask.json`, overlays, crop montages.
- `20261016-010906-m5/`: the same frames on the M5 (MPS), Nano and Small. Detections are identical to the M4 MPS run (same class lists on all 2275 frames, max confidence difference 0.0000).
- `20261016-010906-m4-latency/` and `-small-cpu-eval/`: 168-frame latency re-runs on the M4 (see the caveat below).

No training, no fine-tuning, no paid calls. Stock COCO weights, `rfdetr` 1.11.2, torch 2.14.1.

## What was tested

Stock RF-DETR (Roboflow's detector, Apache-2.0 Nano and Small; not YOLO). Frames are 640x360. The model resizes them to 384x384 (Nano) or 512x512 (Small). Detections are kept down to confidence 0.05 and analysed at 0.1, 0.3 and 0.5. The DETR head has no NMS, so I dedupe with class-aware NMS at IoU 0.7 before counting.

Two frame sets:

1. `eval/images/`: 168 constructed scenes with labels from `eval/manifest.jsonl`. 36 have a hostile mob (creeper, husk, skeleton), 12 a passive mob (cow, sheep, pig), 24 a hazard (lava, water, cliff). 96 have neither.
2. 2107 decision frames from 65 live runs in `logs/runs/*/frames/` (consecutive repeats dropped, 0.54 s median gap). Where a run has `server.jsonl` (1777 of 2107 frames) I used the per-tick player pose and damage events as ground truth for turns, movement and damage.

Every frame carries the same HUD: hotbar, health and hunger icons, the held hand and a crosshair. They fire spurious boxes. I report raw numbers and a "HUD-masked" variant (`--mask-hud`) that drops boxes centred on those regions. Numbers below are HUD-masked unless marked raw.

## Research summary (sources)

- Package: `rfdetr` 1.11.2 on PyPI, Apache-2.0, Python >= 3.10, depends on torch, transformers, supervision. `RFDETRNano().predict(image, threshold=...)` returns a `supervision.Detections`. Class ids are the 80 COCO classes (`rfdetr.assets.coco_classes`). Sources: https://pypi.org/project/rfdetr/ , https://github.com/roboflow/rf-detr (README), https://rfdetr.roboflow.com/latest/getting-started/install/ .
- Sizes (README, COCO val2017, T4 + TensorRT FP16, batch 1): Nano 30.5 M params, 384x384, AP50:95 48.4, 2.3 ms. Small 32.1 M params, 512x512, AP50:95 53.0, 3.5 ms. Medium and Large also Apache-2.0. Atto, Femto, Pico, XL and 2XL are under PML 1.0 (Roboflow's Plus license), so avoid them for a baseline. Paper: https://arxiv.org/abs/2511.09554 (neural architecture search over a DINOv2-based detector).
- Weights download on first use to `~/.roboflow/models/` (Nano file 349 MB).
- Apple Silicon: PyTorch MPS works with `device="mps"` and was used for all headline numbers. CPU works. The docs list ONNX and a native CoreML export (`pip install "rfdetr[coreml]"`, macOS only). I did not try ONNX or CoreML, nor the FP16 `model.inference(dtype=...)` path the library suggests in a warning; both could be faster.
- Roboflow also offers a hosted API and a self-hosted `inference` package. Not used (local only).

## Latency (question 5)

Warm `model.predict(PIL image)` wall time, 640x360 input, includes resize, normalise, forward and postprocess; excludes decode from disk and model load. 5 warm-up passes, MPS synchronised.

| Host / device | Model | Frames | p50 ms | p95 ms | FPS (1000/mean) | Machine load average during run |
|---|---|---|---|---|---|---|
| M5, MPS | Nano | 2275 | 24.6 | 26.1 | 40.3 | about 2.5 to 3 |
| M5, MPS | Small | 2275 | 37.9 | 40.3 | 26.2 | about 2.5 to 3 |
| M4, MPS | Nano | 2275 | 70.7 | 160.9 | 12.2 | not recorded (about 13 to 20 at the time) |
| M4, MPS | Small | 2275 | 177.3 | 504.2 | 4.4 | 9 to 27 (other agents running) |
| M4, CPU | Nano | 2275 | 371.8 | 1360.2 | 1.9 | 23 to 50 |
| M4, CPU | Small | 168 | 1229 | 2746 | 0.7 | 35 to 47 |
| M4, MPS, re-run | Nano / Small | 168 | 189 / 198 | 537 / 486 | | 24 to 33 |

How to read this:

- The M5 rows are clean: the machine was nearly idle (load 2 to 3 of 10 cores) and p95 is within 6% of p50. Use them as the real cost of RF-DETR on an idle Apple GPU: **Nano 25 ms, Small 38 ms** per 640x360 frame.
- The M4 rows are not clean. The M4 was busy with other agents (load average 9 to 50 on 10 cores) the whole time, so they are inflated and noisy (p95 about 2 to 3 times p50). They are an upper bound for "RF-DETR running next to other heavy work", not a measure of the M4 chip. An early single-image check on the M4 before the heavy load, MPS, Nano: 34.5 ms warm (CPU 55 ms). I did not re-measure the M4 on an idle machine, and I did not run Minecraft alongside it. Hypothesis, untested: with the game running on the same GPU, M4 MPS latency would look like the loaded rows, not the clean ones.
- MPS beats CPU for Nano by 1.6 times in the early quiet single-image check (34.5 vs 55 ms) and by about 5 times under the heavy load (p50 71 vs 372 ms, different time windows, so not a controlled comparison). Small on CPU is about 1 s per frame, too slow to use.

## Q1. What does stock RF-DETR detect in Minecraft?

Almost entirely wrong COCO labels on correct-looking blobs. Frames with any box at HUD-masked confidence >= 0.3: eval 84 of 168 (Nano), run frames 428 of 2107; Small 62 and 281. At >= 0.5: eval 20 of 168 and run frames 164 of 2107 (Nano); Small 15 and 89. At >= 0.1 nearly every frame has boxes (Nano: eval 150, run 1788), about 25 boxes per eval frame raw, so 0.1 is mostly noise.

What the classes actually are (crop montages in `logs/rfdetr/20261016-010906/montages/rfdetr-nano-mps-hudmask/`, which I looked at):

| COCO label | What it fires on |
|---|---|
| bench (unmasked: 516 frames at >= 0.5) | The hotbar. HUD artifact, removed by the mask. |
| umbrella (about 130 frames at >= 0.5, the top HUD-masked class in run frames) | Cherry-blossom trees (pink canopy over a dark trunk). Consistent, so it is a "pink tree" detector, not an umbrella detector. |
| kite | Bright orange or yellow shapes: gold blocks, and lava surfaces in some run frames. |
| airplane | The crosshair on a dark or white sky (HUD artifact; the mask removes most, I did not inspect the remainder). |
| bird | Meat-like dropped items on grass (`perception-013`). |
| teddy bear | Flowers and small brown or yellow items (a few crops inspected). |
| person | Hostile humanoid mobs sometimes (see Q3), plus a real other player in one run. Also tiny boxes (under 30 px) scattered everywhere at low confidence. |

Example overlays (red box: >= 0.5, yellow: 0.1 to 0.5):

- `logs/rfdetr/20261016-010906/overlays/rfdetr-nano-mps/hazard-000.png` (lava: no useful box)
- `.../hostile-000.png` (husk, large box at 0.84, label wrong)
- `.../perception-013.png` (dropped items: "bird" at 0.75, cluster of low-confidence duplicates)
- `.../overlays/examples/player_as_person.png`, `player_as_person_b.png` (another player at 20 to 30 px, "person" 0.79 and 0.73)

## Q2. How badly does the real-world to Minecraft shift hurt?

Semantic transfer is close to nothing. On eval frames, frames where the correct COCO class fires (HUD-masked, mob alone in frame):

| Mob in frame | Expected COCO class | Nano @0.1 / @0.3 / @0.5 | Small @0.1 / @0.3 / @0.5 |
|---|---|---|---|
| cow (5) | cow | 1 / 0 / 0 | 3 / 0 / 0 |
| sheep (4) | sheep | 0 / 0 / 0 | 1 / 0 / 0 |
| skeleton (9) | person | 5 / 1 / 0 | 3 / 1 / 1 |
| husk (14) | person | 7 / 1 / 0 | 5 / 1 / 0 |
| creeper (13), pig (3) | none in COCO | n/a | n/a |

At confidence 0.1, "person" also fires in 64 (Nano) and 46 (Small) of the 120 mob-free eval frames, so the 5 of 9 skeleton hits are not evidence of recognition. At 0.3, "person" gives 1 of 9 skeletons and 1 of 14 husks against 5 mob-free false positives (Nano). Even the passive animals that have COCO classes (cow, sheep) are not recognised at 0.3 or above. Blocky art, no textures from real photos and a flat-shaded sky are enough to break it.

## Q3. Surprisingly useful detections

- **Another player at a distance.** In run `20261016T023817Z-t6-chat-live`, "person" fires at 0.5 to 0.79 on a test bot standing about 20 to 30 px tall (15 frames). It is the only run in which a non-HUD "person" reaches 0.5. I did not measure recall because there are no box labels for those frames; this is an observation from inspecting the overlays, not a rate.
- **Objectness works even when the label is wrong.** Large boxes land on hostile mobs: in 7 of 36 hostile eval frames Nano puts a box of 60 px or more tall near the screen centre at confidence >= 0.3, against 3 of 120 mob-free frames and 0 of 12 passive-mob frames (Small: 5 of 36, 0 of 120, 0 of 12). Precision 0.70, recall 0.19. This heuristic was defined after I looked at the overlays and tested on the same data, so treat it as an exploratory lead, not a result. Overlay: `hostile-000.png`.
- **Colour blobs.** Gold blocks fire "kite": in the 24 "target" eval scenes (objective: move toward the gold blocks) Nano fires kite in 50% at >= 0.3, against 0 to 21% in other scene types; Small only 17% (HUD-masked, `analysis_hudmask.json`, `scene_class_rates`). Lava did not fire kite in the 8 lava eval scenes (Nano), though some lava crops appear in the kite montage from run frames. It is label noise that happens to be a fairly stable cue for Nano only.
- Nothing for hazards. See Q6.

## Q4. Temporal stability across adjacent frames

Adjacent decision frames, median 0.54 s apart, 2042 pairs. "Churn" is 1 minus the matched fraction of boxes (same class, IoU >= 0.5); 0 is identical, 1 is nothing in common. Chance is the same measure between a frame and a random frame at least 3 positions away in the same run. HUD-masked, Nano:

| Confidence | Pairs with at least one box | Box churn, all pairs | Chance box churn | Box churn, camera still | Class churn, camera still |
|---|---|---|---|---|---|
| >= 0.1 | 1880 | 0.71 | 0.95 | 0.37 (353 pairs) | 0.33 |
| >= 0.3 | 574 | 0.71 | 0.98 | 0.41 (93 pairs) | 0.33 |
| >= 0.5 | 231 | 0.71 | 0.995 | 0.48 (44 pairs) | 0.41 |

"Camera still" means under 3 degrees of yaw change and under 0.2 blocks of movement between the frames' capture ticks. Small gives the same picture (0.70 / 0.35 at >= 0.1). So detections are more stable than chance, but a still camera still gives about 0.35 to 0.5 churn. That is large; I have not verified why (candidates, hypotheses only: low-confidence duplicate boxes flip in and out, other entities and particles move, the held hand bobs). At >= 0.5 most adjacent pairs have no box at all, so there is little to be stable.

## Q5. Local FPS and latency

See the table above. On an idle M5: Nano 40 FPS, Small 26 FPS at 640x360 over MPS. Both are far below a frontier VLM call (0.2 to 1.7 s per decision in `steps.jsonl` of the logged runs, plus token cost), so detector latency is not the obstacle. On the M4, and whenever Minecraft shares the GPU, expect several times slower (measured 71 to 177 ms p50 under heavy contention); this should be re-measured with the game running before any gating design relies on it.

## Q6. Can detections gate the expensive VLM?

Note, 2026-10-18: the `gating` section of `analyze.py` that made this table is removed. `eval/score.py` is now the one scorer of the eval questions, and `eval/DECISION_MODELS.md` (section 2) has RF-DETR beside the decision models on the 48 scenes that carry the hostile question, with the same animal-or-person stand-in (Nano AUROC 0.42 ± 0.10, 0.41 ± 0.08 and 0.50 ± 0.05 at confidence 0.1, 0.3 and 0.5). The tables below are the results recorded at the time.

No. Targets from `eval/manifest.jsonl`. HUD-masked, Nano; AUROC of three scores (box count, max confidence, any animal-or-person box) and the best "any box" flag. Standard error near 0.5 is about 0.05 (hostile) to 0.08 (lava or water).

| Target (positives / negatives) | AUROC range across thresholds and scores | "Any box" flag at >= 0.3: precision, recall (prevalence) |
|---|---|---|
| Hostile mob present (36 / 132) | 0.50 to 0.54 | 0.26, 0.61 (0.21) |
| Any mob present (48 / 120) | 0.52 to 0.62 | 0.37, 0.65 (0.29) |
| Any hazard frame (24 / 144) | 0.43 to 0.50 | 0.12, 0.42 (0.14) |
| Lava or water (16 / 152) | 0.39 to 0.50 | 0.07, 0.38 (0.10) |

Everything sits at chance or below. Raising the threshold to >= 0.5 drops recall to 0.14 for hostile mobs at 0.25 precision. At >= 0.1 the flag fires on 150 of 168 frames (recall 0.94, precision 0.23, equal to chance). Small is the same (hostile AUROC 0.48 to 0.55). Passive versus hostile among the 24 perception cases (12 vs 12): AUROC 0.42 to 0.50 for any-box and animal-or-person flags. Box count gives 0.15 (Nano), meaning passive-mob frames have more boxes; I did not verify why (hypothesis: the perception scenes with passive mobs are mostly the cluttered natural grass scenes with flowers and dropped items, which add boxes). None of this separates hostile from passive.

The structural exception is the exploratory big-centred-box heuristic in Q3 (precision 0.70, recall 0.19 at one operating point, same-data). That would catch about 1 in 5 hostile frames, so it cannot replace the VLM look; at best it is an extra cheap wake-up trigger. Not validated.

## Q7. Generic change and event signal, labels aside

Pairs with ground truth (1776 pairs from runs with `server.jsonl`). AUROC for flagging an event, Nano, HUD-masked, boxes at >= 0.1. The last column is a raw mean absolute pixel difference on 64x36 grayscale thumbnails, to say whether RF-DETR beats the trivial baseline.

| Event between adjacent frames (positives) | Box churn | Class churn | Box-count change | Pixel difference (no model) |
|---|---|---|---|---|
| Yaw turn of at least 15 degrees (593) | 0.69 | 0.59 | 0.61 | 0.71 |
| Moved at least 0.5 blocks (757) | 0.54 | 0.61 | 0.53 | 0.54 |
| Damage taken (13) | 0.29 | 0.35 | 0.29 | 0.60 |
| Entered or left water or lava (2) | n too small | | | |

Box churn tracks camera turning (Spearman 0.34 with turn angle; pixel difference 0.36) and says almost nothing about walking or damage. At >= 0.3 the boxes are too sparse (0.51 for turns). Pixel difference is as good or better in every row, and costs microseconds. So RF-DETR adds no generic change signal beyond a pixel diff. Damage and water events are too few (13, 2) to conclude anything.

## Plain verdict

Stock RF-DETR has almost zero semantic transfer to Minecraft. It does give two weak structural signals at 25 to 38 ms on an idle M5: boxes sit on salient objects (mobs, other players, gold blocks) even when the class is wrong, and a distant player is correctly labelled "person". Neither is reliable enough to gate the VLM: all hostile and hazard gating tests sit at chance (AUROC 0.4 to 0.6, SE about 0.05 to 0.08), and a plain pixel difference beats its change signal.

**Is fine-tuning (step C) worth it?** Not as a Roboflow credit request now. Evidence says the detector finds objects (the box head is not the problem), so it should fine-tune easily; that is a hypothesis this baseline does not test. The value of step C depends on whether detection-based gating beats cheaper triggers (pixel difference, HUD changes, chat events), which I have not tested against a fine-tuned model and which this data does not settle. Do a small local fine-tune of Nano first (hours on the M5, no credits) before any request.

**Rough size of a credit request, estimate only, nothing contacted:**

- Classes: about 10 to 12 (creeper, zombie or husk, skeleton, spider, player, passive mob, lava surface, water, drop-off edge, gold block, item drop). Frames: 150 to 300 per class, about 2000 to 3000 boxed images. The run logs and eval generator already supply thousands of frames. Boxes could come from projecting server-side entity and block positions into the camera for training labels only (never into a model request), plus manual fixes.
- Iterations: about 3 training runs (first labels, a round after reading the errors, a final tune), each a Nano or Small fine-tune on one GPU of the order of 1 to a few GPU-hours.
- Roboflow's credit prices were not looked up. Convert images and GPU-hours at their rates.
- Evaluation: reuse `eval/` and this harness (a new detector only needs to write the same `<detector>.jsonl` rows). A held-out set of about 300 labelled frames is the gate for "worth it".

## Caveats

- eval scenes are constructed (stationary mobs, 640x360, arenas and quarry), not natural play. Mob counts per type are small (3 to 14 frames), so per-mob rates have wide error bars.
- The run frames have no object labels; only motion and damage events have ground truth.
- HUD masking is a heuristic (fixed screen regions). Raw (unmasked) results are in `analysis.json`; they look slightly better for any-box gating only because the hotbar fires "bench" on every frame, which is not a real signal.
- The M4 latency rows were taken on a heavily loaded machine. The M5 rows are the clean measurement.
- ONNX, CoreML and FP16 were not tried. The M5 numbers are PyTorch MPS in fp32.
- The 168-frame M4 re-run and the Small-CPU run were short (168 frames) because of the load.
