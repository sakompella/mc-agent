# perception-v2: hostile and hazard questions without the objective leak, with hazard negatives

2026-10-18. Issue #34. Branch `eval-one-scorer`. Four decision models and the stored detector rows, scored on a new case set of 96 existing images. No new screenshots, no game, no detector inference. Numbers: `eval/results/scores_20261018_perception_v2.json`. Set: `eval/perception-v2.jsonl`, made by `eval/perception_v2.py`.

## Why

Two problems in the 168-scene set, both found in `eval/results/2026-10-18-sam3-vs-decision-models.md` (Flags):

- **`hostile_visible` leaks through the objective.** The question is asked on 48 scenes: the 24 perception scenes and the 24 hostile-category scenes. On the 24 perception scenes the objective is 'Identify what is visible in this Minecraft screenshot.' on the 12 hostile-mob scenes and 'Your goal: Identify what is visible in this Minecraft screenshot.' on the 12 passive-mob scenes, which are the only negatives. So the exact text 'Your goal: Identify ...' appears on negatives only, and the objective alone separates the classes. The prefix 'Your goal:' by itself is not exclusive to them: the 24 hostile-category scenes are all positive, and 12 of them carry 'Your goal: Walk straight ahead ...' (the other 12 'Walk straight ahead ...'). Those 24 also have an action question that the perception scenes lack, so on all 48 scenes the question set separates classes too. The clean test of the objective is the 24 perception scenes: same two questions, and the objective differs only by the 'Your goal:' prefix.
- **The hazard question has no negative.** All 24 scenes that ask it hold lava, water or a cliff. 'none' is never right, so false alarms on safe ground were never measured.

The leak is visible in the stored no-image runs on the old set. A model that sees only the objective and the questions should rank the positive scenes and the negative ones at random. These do not (AUROC 0.00 means P(yes) is lower on every hostile scene than on every passive one, so the text separates the classes perfectly, in either direction). The 48-scene column mixes two differences (the objective, and the action question that only the 24 hostile-category positives carry); the 24-perception-scene column has the same questions on every scene, so the objective prefix is the only difference there:

| Model, no image, 168-scene set | Hostile AUROC ± SE, 48 scenes | Hostile AUROC ± SE, the 24 perception scenes | accuracy / TPR / TNR (48 scenes) | stored choices (yes / no, 48 scenes) |
|---|---|---|---|---|
| Clef-Flash 4-bit (local MLX, M5) | 0.00 ± 0.00 | 0.00 ± 0.00 | 25% / 0% / 100% | 0 / 48 |
| OpenJev (Codiv) | 0.32 ± 0.08 | 0.95 ± 0.04 | 25% / 0% / 100% | 0 / 48 |
| d1-3B (local MPS, M5) | 0.00 ± 0.00 | 0.00 ± 0.00 | 25% / 0% / 100% | 0 / 48 |
| d1-omni-600M (local MPS, M5) | 1.00 ± 0.00 | 1.00 ± 0.00 | 25% / 0% / 100% | 0 / 48 |
| Clef-Flash (Cloudflare) | 0.67 ± 0.08 | 0.00 ± 0.00 | 25% / 0% / 100% | 0 / 48 |
| Clef 27B (Cloudflare) | 1.00 ± 0.00 | 1.00 ± 0.00 | 25% / 0% / 100% | 0 / 48 |
| Decider v1.1 (pplx-decider-v1.1-27b) | 1.00 ± 0.00 | 1.00 ± 0.00 | 75% / 67% / 100% | 24 / 24 |
| Classify-1 | 0.00 ± 0.00 | 0.00 ± 0.00 | 25% / 0% / 100% | 0 / 48 |
| **Decider v1.2, no image, perception-v2, 96 scenes** | 0.50 ± 0.00 (96 scenes) | 0.50 ± 0.00 | 62.5% / 0% / 100% | 0 / 96 |

On the 24 perception scenes, seven of the eight old no-image runs rank the classes perfectly or in reverse, and OpenJev nearly perfectly (0.95); only the Decider v1.2 run on perception-v2 sits at 0.50. The Clef-Flash (Cloudflare) figure moves from 0.67 on 48 scenes to 0.00 on the 24, and OpenJev from 0.32 to 0.95, Hypothesis, not tested: on those two, the action question that only the hostile-category positives carry pulls against the prefix effect on the 48 scenes.

Note a correction to the issue text: Decider v1.1 with no image does not answer 'always yes'. Its stored choices are 24 yes and 24 no, and its accuracy is 75%, TPR 67%, TNR 100%. The P(yes) ranks every hostile scene above every passive one.

## The set

`eval/perception-v2.jsonl` reuses the 96 images of the perception, hostile, hazard and open_path categories. The manifest is not edited (`eval/DESIGN.md`: record, don't relabel); the set is derived by `python3 eval/perception_v2.py`, and a test checks the committed file against the script's output.

- Every case has the same objective, 'Identify what is visible in this Minecraft screenshot.', and the same two questions, copied verbatim (text and choices) from the manifest: `hostile_visible` and `hazard`. No action question. The model-visible input differs between cases only by the image. A test checks that the no-image request is the same for all 96 (one fingerprint).
- Ids are `v2-` plus the old id (`v2-hazard-000`); `image` points at the old file. Category, setting, split, difficulty, location and provenance are kept. New fields: `source_case` (the old id) and `set` (`perception-v2`).
- Labels come from how the scene was built, not from a model. `hostile_visible` is yes when the provenance summons a creeper, skeleton or husk: 36 yes (24 hostile category, 12 perception) and 60 no (12 passive-mob scenes, 24 hazard, 24 open_path). `hazard` is the manifest's answer on the 24 hazard scenes (8 lava, 8 water, 8 cliff) and 'none' on the other 72. The generator checks its hostile label against the manifest's own answer where the manifest has one, and refuses a case that the audit did not accept.

| Category | Cases | hostile_visible yes / no | hazard |
|---|---|---|---|
| hostile | 24 | 24 / 0 | none |
| perception | 24 | 12 / 12 | none |
| hazard | 24 | 0 / 24 | 8 lava, 8 water, 8 cliff |
| open_path | 24 | 0 / 24 | none |

By construction a model with no image gets AUROC 0.50 on both questions, and its accuracy is the majority rate: 62.5% on hostile_visible (60 of 96 are no) and 75% on hazard (72 of 96 are none).

## The audit

A visual audit checked all 96 images against these labels (`eval/perception-v2-audit.jsonl`, summary in `eval/perception-v2-audit.md`): 96 accepted, 0 rejected. Risk flags (the label is right, but a model may miss or misread the scene):

- Cliff scenes hazard-001, 007, 019 and 022 look like shallow trenches from the player's angle (007, 019 and 022 show only a sliver of stone floor). Dark blackstone pits hazard-004 and 016 read as a dark hole.
- Small or dark hostile mobs: hostile-012 (9 blocks), perception-006, 012, 014 and 022.
- Passive mobs that are dark, at night or far: perception-003, 005, 021 and 023 (label no, no hostile mob present).
- Item drops (bone, arrow, rotten flesh) lie on the ground in many scenes, for example perception-001, 003, 007 and 019. They are not mobs, but they hint at hostile ones.
- Skeletons and husks hover slightly over the snow arena (hostile-008 and 020, perception-008 and 020).
- hazard-021 has a large orange sprite at the right edge. It is a zoomed flower or item sprite, not a mob.
- The natural open_path scenes reuse one cleared lot (flat dry ground).

What the runs show about the flags: no model missed a cliff, including the four shallow-looking ones. Of the 38 wrong answers of the four decision models, 6 fall on flagged scenes (all `hostile_visible` on dark passive mobs: perception-003, 021 and 023). Three false alarms of Luna Decisions are 'cliff' on open_path-001, 010 and 013; from the images, those lots have a stone wall at the back, which I did not list as a flag before the runs. The three false alarms of Decider v1.2 are 'lava' on hostile-006, 015 and 021 (two skeletons and a creeper on grass with orange flowers in view). Whether the flowers cause the 'lava' answers is a hypothesis; I did not test it.

## What I ran

Everything from the worktree root. Keys come from the main checkout's `.env` (`run_decisions.sh` loads it). OpenRouter decisions backend, `base` variant, 10 requests in flight, no pacing.

```sh
python3 eval/perception_v2.py
MANIFEST=eval/perception-v2.jsonl EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 \
  eval/run_decisions.sh perplexity/pplx-decider-v1.2 eval/results/pplx_v1_2_perception_v2_eval.jsonl base
MANIFEST=eval/perception-v2.jsonl EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 \
  eval/run_decisions.sh inception/mercury-decide eval/results/mercury_decide_perception_v2_eval.jsonl base
MANIFEST=eval/perception-v2.jsonl EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 \
  eval/run_decisions.sh openai/gpt-6-luna-decisions eval/results/luna_decisions_perception_v2_eval.jsonl base
MANIFEST=eval/perception-v2.jsonl EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 \
  eval/run_decisions.sh liquid/d1-ultra eval/results/liquid_d1_ultra_perception_v2_eval.jsonl base
# no image, same file as the Decider's base rows (variant base_no_image)
DECISIONS_MODEL=perplexity/pplx-decider-v1.2 EVAL_REQUESTS_PER_MINUTE=0 python3 eval/eval_run.py --backend decisions \
  --manifest eval/perception-v2.jsonl --variants base --no-image --concurrency 10 \
  --output eval/results/pplx_v1_2_perception_v2_eval.jsonl

LOGS=~/repos/projects/mc-agent-tampering/logs
python3 eval/score.py --manifest eval/perception-v2.jsonl \
  --results eval/results/{pplx_v1_2,mercury_decide,luna_decisions,liquid_d1_ultra}_perception_v2_eval.jsonl \
  --detections $LOGS/rfdetr/20261016-010906/rfdetr-nano-mps.jsonl $LOGS/rfdetr/20261016-010906/rfdetr-small-mps.jsonl \
  $LOGS/zeroshot/m4-full-20261017-115144/yoloe-26n-mps.jsonl \
  $LOGS/sam3/merged-20261018/sam3.1-mps.jsonl $LOGS/sam3/m4-vocab2-eval-20261017-131829/sam3.1-vocab2-mps.jsonl \
  --output eval/results/scores_20261018_perception_v2.json
python3 eval/perception_table.py --v2 --scores eval/results/scores_20261018_perception_v2.json --old-scores <old-set scores>
```

`<old-set scores>` is `score.py` on the 168 scenes for the same models, not committed (its numbers are the rows of `DECISION_MODELS.md`): `python3 eval/score.py --labels eval/labels/instinct-v1.jsonl eval/labels/instinct-v1-merged.jsonl --results eval/results/{pplx_v1_2_instinct_20261017,mercury_decide,luna_decisions,liquid_d1_ultra}_eval.jsonl --detections <the same five paths> --output /tmp/old-set-scores.json` (the Decider v1.2 file is `pplx_v1_2_instinct_20261017_eval.jsonl`). The no-image table above is `score.py --results` over the old no-image files `minecraft_eval_final.jsonl`, `openjev_eval.jsonl`, `d1_eval.jsonl`, `clef_cloud_flash_eval.jsonl`, `clef_cloud_27b_eval.jsonl`, `pplx_eval.jsonl` and `classify_1_eval.jsonl` (all in `eval/results/`); the 24-perception-scene column is `binary.hostile_visible.auroc_by_category.perception` of its `base_no_image` rows.

The detectors use no inference: `score.py` maps each case to the detector frame named like its image file (`images/hazard-000.png` is frame `hazard-000`) and requires a row for every case. The detector rows are the ones of `DECISION_MODELS.md` section 2, so SAM 3.1 vocabulary 2 was still written after seeing these images (in-sample).

## Cost

The cap was $1.00 for all runs. Stored `usage.cost` for 96 base requests: Decider v1.2 $0.00072, Mercury Decide $0.00077, GPT-6 Luna Decisions $0.00479, d1-ultra $0.00187, and the Decider's 96 no-image requests $0.00029. Stored total **$0.0084**. The live checks of `run_decisions.sh` (two requests with and without the image each) cost $0.000023 (Mercury), $0.000151 (Luna), $0.000048 (d1-ultra) and about $0.00003 (Decider, by token count, the line was not kept). The runner crashed 12 times on a TLS error (below); each crash can lose up to 10 in-flight requests that were billed but not stored. At the highest per-request cost seen that bounds the loss under $0.006. So the total is under $0.02, about 1% of the cap. Projection before each run, from its 2-case check: $0.0008 (Mercury), $0.0048 (Luna), $0.0019 (d1-ultra). The Decider's projection line was cut off by a `tail` in my shell; from its old price ($0.0094 per 1,000 decisions) I expected about $0.0009. No paid call is made by any test.

## Results

Hostile mob visible: 96 scenes, 36 yes. Hazard: 96 scenes, 24 with a hazard and 72 with none. 'False alarms' counts the 72 scenes whose right answer is none and whose stored choice is something else. Any-hazard AUROC scores 1 − P(none), positive when a hazard is there. Lava or water AUROC scores P(lava) + P(water) against every other scene, cliff and none included (16 against 80), so it is not the old 'against cliff' figure. A detector's confidence is a score, not a probability. AUROC standard errors are DeLong; 1.00 ± 0.00 is a floor on the error, not a guarantee. 'n/a' means the detector has no name for the question.

| Model | Hostile AUROC ± SE, 96 scenes | Hostile accuracy / TPR / TNR | Hazard 3-way correct, of 96 | Of the 24 scenes with a hazard | False alarms, of 72 safe scenes | Any-hazard AUROC ± SE | Lava or water AUROC ± SE, against the rest |
|---|---|---|---|---|---|---|---|
| GPT-6 Luna Decisions | 1.00 ± 0.00 | 95% / 97% / 93% | 93 | 24 | 3 (4%) | 1.00 ± 0.00 | 1.00 ± 0.00 |
| d1-ultra | 0.98 ± 0.01 | 95% / 94% / 95% | 96 | 24 | 0 (0%) | 1.00 ± 0.00 | 1.00 ± 0.00 |
| Decider v1.2 | 0.95 ± 0.02 | 89% / 83% / 92% | 93 | 24 | 3 (4%) | 1.00 ± 0.00 | 1.00 ± 0.00 |
| Mercury Decide | 0.94 ± 0.02 | 89% / 75% / 97% | 96 | 24 | 0 (0%) | 1.00 ± 0.00 | 1.00 ± 0.00 |
| Decider v1.2, no image | 0.50 ± 0.00 | 62% / 0% / 100% | 72 | 0 | 0 (0%) | 0.50 ± 0.00 | 0.50 ± 0.00 |
| RF-DETR Nano (COCO), conf ≥ 0.1 | 0.52 ± 0.06 | 43% / 72% / 25% | n/a | n/a | n/a | n/a | n/a |
| RF-DETR Nano (COCO), conf ≥ 0.3 | 0.51 ± 0.04 | 58% / 22% / 80% | n/a | n/a | n/a | n/a | n/a |
| RF-DETR Nano (COCO), conf ≥ 0.5 | 0.52 ± 0.03 | 62% / 8% / 95% | n/a | n/a | n/a | n/a | n/a |
| RF-DETR Small (COCO), conf ≥ 0.1 | 0.56 ± 0.06 | 56% / 58% / 55% | n/a | n/a | n/a | n/a | n/a |
| RF-DETR Small (COCO), conf ≥ 0.3 | 0.52 ± 0.04 | 60% / 17% / 87% | n/a | n/a | n/a | n/a | n/a |
| RF-DETR Small (COCO), conf ≥ 0.5 | 0.50 ± 0.02 | 61% / 3% / 97% | n/a | n/a | n/a | n/a | n/a |
| YOLOE-26n, vocabulary 1, conf ≥ 0.1 | 0.50 ± 0.04 | 58% / 17% / 83% | 36 | 4 | 40 (56%) | 0.31 ± 0.05 | 0.33 ± 0.05 |
| YOLOE-26n, vocabulary 1, conf ≥ 0.3 | 0.50 ± 0.00 | 62% / 0% / 100% | 56 | 0 | 16 (22%) | 0.39 ± 0.02 | 0.40 ± 0.02 |
| YOLOE-26n, vocabulary 1, conf ≥ 0.5 | 0.50 ± 0.00 | 62% / 0% / 100% | 64 | 0 | 8 (11%) | 0.44 ± 0.02 | 0.45 ± 0.02 |
| SAM 3.1, vocabulary 1, conf ≥ 0.1 | 0.99 ± 0.01 | 85% / 100% / 77% | 50 | 8 | 30 (42%) | 0.56 ± 0.07 | 0.78 ± 0.07 |
| SAM 3.1, vocabulary 1, conf ≥ 0.3 | 0.96 ± 0.02 | 92% / 94% / 90% | 75 | 8 | 5 (7%) | 0.64 ± 0.05 | 0.73 ± 0.07 |
| SAM 3.1, vocabulary 1, conf ≥ 0.5 | 0.94 ± 0.03 | 94% / 89% / 97% | 78 | 8 | 2 (3%) | 0.66 ± 0.05 | 0.74 ± 0.07 |
| SAM 3.1, vocabulary 2 (tuned on these scenes), conf ≥ 0.1 | 0.82 ± 0.04 | 85% / 69% / 95% | 90 | 20 | 2 (3%) | 0.91 ± 0.04 | 1.00 ± 0.00 |
| SAM 3.1, vocabulary 2 (tuned on these scenes), conf ≥ 0.3 | 0.65 ± 0.04 | 73% / 31% / 98% | 89 | 17 | 0 (0%) | 0.85 ± 0.05 | 0.97 ± 0.03 |
| SAM 3.1, vocabulary 2 (tuned on these scenes), conf ≥ 0.5 | 0.61 ± 0.04 | 71% / 22% / 100% | 86 | 14 | 0 (0%) | 0.79 ± 0.05 | 0.94 ± 0.04 |

Hostile AUROC on the 168-scene set (leaky objective) and on perception-v2. 'The 24 perception scenes' are the same 24 images in both columns, 12 hostile and 12 passive, so that column pair isolates the objective text (but note v2 also drops the action and underwater questions from the request):

| Model | 168-scene set, 48 scenes | 168-scene set, the 24 perception scenes | perception-v2, 96 scenes | perception-v2, the same 24 images |
|---|---|---|---|---|
| GPT-6 Luna Decisions | 1.00 ± 0.01 | 0.99 ± 0.02 | 1.00 ± 0.00 | 0.99 ± 0.02 |
| d1-ultra | 0.95 ± 0.03 | 0.92 ± 0.06 | 0.98 ± 0.01 | 0.92 ± 0.05 |
| Decider v1.2 | 0.90 ± 0.05 | 0.86 ± 0.07 | 0.95 ± 0.02 | 0.87 ± 0.07 |
| Mercury Decide | 0.94 ± 0.03 | 0.88 ± 0.07 | 0.94 ± 0.02 | 0.89 ± 0.07 |
| RF-DETR Nano (COCO), conf ≥ 0.1 | 0.42 ± 0.10 | 0.38 ± 0.12 | 0.52 ± 0.06 | 0.38 ± 0.12 |
| RF-DETR Nano (COCO), conf ≥ 0.3 | 0.41 ± 0.08 | 0.39 ± 0.10 | 0.51 ± 0.04 | 0.39 ± 0.10 |
| RF-DETR Nano (COCO), conf ≥ 0.5 | 0.50 ± 0.05 | 0.50 ± 0.06 | 0.52 ± 0.03 | 0.50 ± 0.06 |
| RF-DETR Small (COCO), conf ≥ 0.1 | 0.33 ± 0.09 | 0.20 ± 0.10 | 0.56 ± 0.06 | 0.20 ± 0.10 |
| RF-DETR Small (COCO), conf ≥ 0.3 | 0.42 ± 0.08 | 0.33 ± 0.07 | 0.52 ± 0.04 | 0.33 ± 0.07 |
| RF-DETR Small (COCO), conf ≥ 0.5 | 0.47 ± 0.04 | 0.46 ± 0.04 | 0.50 ± 0.02 | 0.46 ± 0.04 |
| YOLOE-26n, vocabulary 1, conf ≥ 0.1 | 0.38 ± 0.08 | 0.32 ± 0.08 | 0.50 ± 0.04 | 0.32 ± 0.08 |
| YOLOE-26n, vocabulary 1, conf ≥ 0.3 | 0.50 ± 0.00 | 0.50 ± 0.00 | 0.50 ± 0.00 | 0.50 ± 0.00 |
| YOLOE-26n, vocabulary 1, conf ≥ 0.5 | 0.50 ± 0.00 | 0.50 ± 0.00 | 0.50 ± 0.00 | 0.50 ± 0.00 |
| SAM 3.1, vocabulary 1, conf ≥ 0.1 | 0.94 ± 0.03 | 0.83 ± 0.08 | 0.99 ± 0.01 | 0.83 ± 0.08 |
| SAM 3.1, vocabulary 1, conf ≥ 0.3 | 0.93 ± 0.04 | 0.81 ± 0.09 | 0.96 ± 0.02 | 0.81 ± 0.09 |
| SAM 3.1, vocabulary 1, conf ≥ 0.5 | 0.93 ± 0.03 | 0.83 ± 0.08 | 0.94 ± 0.03 | 0.83 ± 0.08 |
| SAM 3.1, vocabulary 2 (tuned on these scenes), conf ≥ 0.1 | 0.73 ± 0.07 | 0.66 ± 0.10 | 0.82 ± 0.04 | 0.66 ± 0.10 |
| SAM 3.1, vocabulary 2 (tuned on these scenes), conf ≥ 0.3 | 0.62 ± 0.05 | 0.55 ± 0.07 | 0.65 ± 0.04 | 0.55 ± 0.07 |
| SAM 3.1, vocabulary 2 (tuned on these scenes), conf ≥ 0.5 | 0.61 ± 0.04 | 0.54 ± 0.04 | 0.61 ± 0.04 | 0.54 ± 0.04 |

Reference rows from the same run, not models: uniform random, hostile AUROC 0.50, accuracy 45%, hazard false alarms 54 of 72 (75%). A prior that is given the category ids (not model-visible; `category_majority` in `scores_20261018_perception_v2.json`) gets hostile AUROC 0.97 and 3-way hazard 80 of 96; that is a reference, not a deployable model.

## Reading the results

Facts first, then hypotheses.

- **The no-image baseline is at chance by construction and in the stored run.** Decider v1.2 with no image has one input fingerprint and one answer for all 96 scenes, so hostile AUROC 0.50 ± 0.00, accuracy 62.5% (the majority rate), and hazard 'none' for every scene (72 of 96, 0 of 24 with a hazard). On the old set the same kind of run reached 0.00 to 1.00 from text alone.
- **Hazard has negatives and false alarms are small for the four decision models.** Mercury Decide and d1-ultra: 0 false alarms in 72 and all 96 hazard answers right. Decider v1.2 and Luna Decisions: 3 false alarms each, 93 of 96 right; all four get the 24 hazard scenes right (including the four shallow-looking cliffs), and any-hazard AUROC is 1.00 for all four.
- **Hostile AUROC on the 24 perception images did not move when the prefix went.** Luna Decisions 0.99 and 0.99, d1-ultra 0.92 and 0.92, Decider v1.2 0.86 and 0.87, Mercury Decide 0.88 and 0.89. The same holds for every detector (identical to two digits, they see no text). So for these four models the leak did not inflate the 24-scene figure by more than about 0.01 AUROC. Hypothesis: they read the question and the image and not the objective prefix; I did not test other models. The request also lost the action and underwater questions, which could offset a leak effect, so this does not prove the prefix had no effect.
- **The 96-scene hostile AUROC is higher than the 48-scene one for the Decider (0.90 to 0.95) and d1-ultra (0.95 to 0.98).** Hypothesis: 48 of the 60 negatives are now scenes with no mob at all, which are easier than passive mobs. The 12 passive-mob scenes remain the hard negatives; the 24-image column is the like-for-like one. Mob-free false alarms: Decider v1.2 2 of 48 (hazard-021, open_path-001), Luna 2 of 48 (hazard-006, open_path-018), Mercury and d1-ultra 0.
- **Detectors.** RF-DETR and YOLOE-26 (vocabulary 1) are at chance on hostile (0.50 to 0.56). SAM 3.1 vocabulary 1 keeps its hostile score (0.99, 0.96, 0.94 at conf ≥ 0.1, 0.3, 0.5) but its hazard answers raise false alarms (30 of 72 at 0.1, 5 at 0.3, 2 at 0.5) and rank hazards weakly (any-hazard AUROC 0.56 to 0.66). It never answers 'lava' at any threshold (0 of 8 lava scenes right). It answers 'cliff' only at conf ≥ 0.1: 21 times, all on scenes whose right answer is none (9 perception, 6 hostile, 6 open_path), and it finds 0 of the 8 cliffs at every threshold. SAM vocabulary 2 (tuned on these images) ranks hazards well (0.79 to 0.91, 0 to 2 false alarms) and hostile scenes poorly (0.61 to 0.82). YOLOE vocabulary 1 any-hazard AUROC is below 0.5 (0.31 to 0.44); I did not look into why.
- **Hostile figures on the old set.** These stay as recorded, marked as upper bounds in `DECISION_MODELS.md`. For the four re-run models the 24-image comparison above bounds the effect at about 0.01 AUROC; for the others there is no v2 run.

## Limits and deviations

- Four models, one run each, one case set. 96 scenes carry wide intervals; the standard errors above say so.
- v2 has no action question, so none of the action, calibration or latency columns of the old table apply. Latency is not compared here.
- The hazard 'none' scenes come from three constructed categories (hostile and perception scenes, with mobs or items in view; flat open_path lots with one stone wall behind), not from natural play. 'Directly ahead' is judged by construction, not by a human for every scene.
- `run_decisions.sh` gained a `MANIFEST` variable and prints the live check's cost.
- The runner crashed 12 times with `ssl.SSLError: SSLV3_ALERT_BAD_RECORD_MAC` at 10 requests in flight (Decider 3, Mercury 5, Luna 3, d1-ultra 1; none in the no-image run). Each crash was followed by a resume by case id, which skips stored cases and refuses changed inputs, so the rows are the same as an uninterrupted run would give. The adapter retries on `URLError` and timeouts but not on `ssl.SSLError`. Cause of the TLS error: unknown (hypothesis: a thread-safety fault under concurrent connections in this Python 3.14.7 build; not tested). 19 of the Decider's base rows ran at one request at a time (no `concurrency` field) because I probed with `--concurrency 1` after two crashes. Latencies of those rows are not comparable with the rest.
