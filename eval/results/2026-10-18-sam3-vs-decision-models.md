# SAM 3.1 against the decision models, on the same eval scenes

2026-10-18. Offline analysis of stored rows. No model was called, no inference was run, the game stack was not used.
Branch `sam3-vs-decision`. Script: `eval/sam3_vs_decision.py` (commit e9d9f4a), replaced by `eval/score.py` (issue #33): the command is in `eval/DECISION_MODELS.md`, section 2, and `eval/test_eval.py` checks its output against `eval/results/2026-10-18-sam3-vs-decision-models.json`; numbers: that file.

## Short answer

- **Hostile mob present.** On the 48 scenes that carry the question, zero-shot SAM 3.1 (vocabulary 1, written before any result) has
  AUROC 0.93 ± 0.04 at conf ≥ 0.3. The Decider v1.2 base row has 0.90 ± 0.05, Mercury Decide 0.94 ± 0.03, d1-ultra 0.95 ± 0.03,
  GPT-6 Luna Decisions 1.00 ± 0.01. The paired DeLong difference between SAM and the Decider is +0.03 ± 0.06 (p = 0.67): SAM
  cannot be told apart from the Decider, Mercury or d1-ultra on 48 scenes, and it is below Luna Decisions by 0.07 (p = 0.06).
  The decision models' number has a text leak in it (see Flags, first item); SAM's has none, because it sees pixels only.
- **Lava, water, cliff.** SAM with its stock words ('lava', 'water', 'cliff') gets lava 0 of 8 and cliff 0 of 8. With the
  words tuned on these scenes ('orange lava', 'water pool', 'deep hole') it gets lava 8, water 7, cliff 2 of 8, 17 of 24 in all.
  Ten decision rows get the 3-way hazard question 24 of 24, including the Decider v1.2, Mercury Decide, d1-ultra and
  Luna Decisions. SAM has no action; the Decider v1.2 picks a safe action in 24 of 24 hazard scenes, Mercury 23, d1-ultra 20.
- **Speed and cost.** A decision call takes 0.3 to 0.5 s at p50 and costs about $0.01 to $0.06 per 1,000 frames. SAM costs $0
  and takes 5.7 s (M5, 20 prompts, partial early run), 7.1 s (M4, 10 prompts) to 10.7 to 17.0 s (M4, 20 prompts) per frame,
  which is 1,000 frames in 1.6 to 4.7 hours of machine time.
- **Use.** Decision model for the runtime gate and the instinct. SAM for offline box labels. Details in the verdict below.

## What was compared, and how the questions map

The decision models answered typed questions on the 168 eval scenes (`eval/DESIGN.md`). Only some questions match what SAM was
asked, and each was asked on a subset of scenes. All truth comes from `eval/manifest.jsonl` (`acceptable`); for the hostile and
hazard questions it equals the labels SAM's analysis used (checked for every scene).

| Job | Decision model question | Scenes asked | SAM score on the same scenes | Not like for like because |
|---|---|---|---|---|
| Hostile mob present | `hostile_visible`, score P(yes), natural threshold P(yes) ≥ 0.5 (the stored choice) | 48 = 24 hostile-category + 24 perception (36 hostile mob, 12 passive mob) | highest confidence among creeper, skeleton, zombie, spider, enderman (vocabulary 1); natural threshold 0.3 (the analysis headline), 0.5 also shown | the 120 other scenes were not asked; the objective text leaks (below) |
| Lava or water present | `hazard` ("What is directly ahead?": lava, cliff, water, none), score P(lava) + P(water) | 24 hazard-category scenes: 8 lava, 8 water, 8 cliff | highest confidence among the lava and water nouns | every scene has a hazard and 'none' is never right, so this is lava/water against cliff; no false-alarm rate exists for the decision models |
| Per class: lava, water, cliff | same question, class with the highest probability | same 24 | class whose noun has the highest confidence if ≥ 0.3, else 'none' | same |
| Per class: creeper, skeleton, husk | not asked. Endpoint: `hostile_visible` 'yes' on scenes of that species | 13 / 9 / 14 | scenes where a hostile noun fires, and where the species' own noun fires (husk = 'zombie') | decision models answer 'a hostile mob', not 'a creeper' |
| Per class: cow, pig, sheep, chicken, tree, chest | not asked | none | n/a | |
| Gold | `side` ("Which side contains the gold blocks?": left, center, right, none), 'found' = answer is not 'none' | 24 target scenes | 'found': a gold-block box at ≥ 0.3; side: from the centre of the top box (thirds of 640 px) | the side cut is mine; see Flags |
| Underwater, wall against step, menu | asked of the decision models only | 48 / 24 / 48 | not asked | SAM has no such prompt |
| Action | `action` (9 choices, or the agent's instinct choices), safe = acceptable set | 24 hazard scenes, `eval/score.py` with the same labels as `DECISION_MODELS.md` | SAM has no action | |

"Base" is the model's `base` variant from the file `eval/DECISION_MODELS.md` names for it. "Best of N" is the best over every other
stored run and prompt variant of that model with the image (compact, explicit, the instinct variants, the jump variants and
reruns), with the lowest of the N next to it. Variants without an image and the two diagnostics that are not valid rows
(`jev_1_14_assets`, `jev_1_14_reversed`) are left out, as are the 2026-10-17 `pplx` slug files, whose every answer equals
Decider v1.2's (`DECISION_MODELS.md`). Choosing the best of N on 48 scenes favours the model; the lowest figure shows how far it can move.

## Results

AUROC standard errors are DeLong (checked against a bootstrap of 4,000 draws on a synthetic 36 / 12 set: 0.103 against 0.100). A
DeLong SE of 0.00 at AUROC 1.00 is a floor, not a guarantee: with 16 against 8 scenes, perfect separation is consistent with a
true AUROC down to about 0.85. SAM's SEs here are DeLong too, so they differ from the Hanley-McNeil figures in its FINDINGS.

### Table A: hostile mob present

48 scenes carry the question: 36 with a hostile mob, 12 with a passive mob. 'Perception only' is the 24 scenes of the perception category (12 hostile, 12 passive), where the objective text differs only by a 'Your goal:' prefix.

| Model | AUROC ± SE, 48 scenes (base) | accuracy / TPR / TNR at P(yes) ≥ 0.5 (base) | AUROC ± SE, perception only 24 (base) | best of N runs and variants, 48 scenes | N |
|---|---|---|---|---|---|
| GPT-6 Luna Decisions | 1.00 ± 0.01 | 96% / 100% / 83% | 0.99 ± 0.02 | 1.00 ± 0.01 (lowest 1.00) | 2 |
| OpenJev (Codiv) | 0.99 ± 0.01 | 90% / 89% / 92% | 1.00 ± 0.00 | 0.99 ± 0.01 (lowest 0.97) | 3 |
| Clef Omni (OpenRouter) | 0.96 ± 0.03 | 77% / 69% / 100% | 0.97 ± 0.03 | 0.96 ± 0.03 (lowest 0.96) | 1 |
| Decider Flash v1.2 | 0.96 ± 0.02 | 90% / 89% / 92% | 0.89 ± 0.07 | 0.96 ± 0.02 (lowest 0.96) | 6 |
| d1-ultra | 0.95 ± 0.03 | 92% / 97% / 75% | 0.92 ± 0.06 | 0.96 ± 0.03 (lowest 0.95) | 2 |
| Span-02 | 0.95 ± 0.03 | 83% / 83% / 83% | 0.95 ± 0.04 | 0.95 ± 0.03 (lowest 0.95) | 1 |
| Clef 27B (Cloudflare) | 0.94 ± 0.03 | 77% / 69% / 100% | 0.89 ± 0.07 | 0.96 ± 0.03 (lowest 0.94) | 3 |
| Decider v1.1 (pplx-decider-v1.1-27b) | 0.94 ± 0.03 | 85% / 86% / 83% | 0.91 ± 0.06 | 0.94 ± 0.03 (lowest 0.94) | 7 |
| Clef 27B (OpenRouter) | 0.94 ± 0.03 | 77% / 69% / 100% | 0.88 ± 0.07 | 0.94 ± 0.03 (lowest 0.94) | 1 |
| gpt-6-luna emulation | 0.94 ± 0.05 | 90% / 89% / 92% | 0.94 ± 0.05 | 0.96 ± 0.04 (lowest 0.94) | 2 |
| Mercury Decide | 0.94 ± 0.03 | 83% / 83% / 83% | 0.88 ± 0.07 | 0.94 ± 0.03 (lowest 0.93) | 14 |
| Mercury Decide :free | 0.94 ± 0.03 | 83% / 83% / 83% | 0.89 ± 0.06 | 0.94 ± 0.03 (lowest 0.94) | 1 |
| Clef-Flash (Cloudflare) | 0.93 ± 0.04 | 81% / 75% / 100% | 0.96 ± 0.04 | 0.93 ± 0.04 (lowest 0.92) | 3 |
| Clef Flash (OpenRouter) | 0.92 ± 0.04 | 79% / 75% / 92% | 0.95 ± 0.04 | 0.92 ± 0.04 (lowest 0.92) | 1 |
| Clef-Flash 4-bit (local MLX, M5) | 0.91 ± 0.04 | 81% / 75% / 100% | 0.97 ± 0.03 | 0.92 ± 0.04 (lowest 0.91) | 3 |
| Classify-1 | 0.91 ± 0.04 | 75% / 72% / 83% | 0.81 ± 0.09 | 0.91 ± 0.04 (lowest 0.91) | 1 |
| Claude Haiku 5.5 | 0.90 ± 0.03 | 85% / 81% / 100% | 0.83 ± 0.07 | 0.93 ± 0.03 (lowest 0.90) | 3 |
| Decider v1.2 | 0.90 ± 0.05 | 79% / 81% / 75% | 0.86 ± 0.07 | 0.90 ± 0.05 (lowest 0.88) | 12 |
| Jev 1.13 | 0.85 ± 0.06 | 67% / 67% / 67% | 0.85 ± 0.08 | 0.85 ± 0.06 (lowest 0.85) | 1 |
| Jev 1.14 | 0.85 ± 0.06 | 77% / 81% / 67% | 0.82 ± 0.09 | 0.85 ± 0.06 (lowest 0.83) | 7 |
| d1-3B (local MPS, M5) | 0.49 ± 0.11 | 29% / 14% / 75% | 0.66 ± 0.12 | 0.49 ± 0.11 (lowest 0.46) | 3 |
| d1-omni-600M (local MPS, M5) | 0.13 ± 0.07 | 27% / 3% / 100% | 0.16 ± 0.09 | 0.13 ± 0.07 (lowest 0.09) | 3 |
| **SAM 3.1 vocab 1: creeper, skeleton, zombie, spider or enderman, conf ≥ 0.1** | 0.94 ± 0.03 | 79% / 100% / 17% | 0.83 ± 0.08 | n/a | 1 |
| **SAM 3.1 vocab 1: creeper, skeleton, zombie, spider or enderman, conf ≥ 0.3** | 0.93 ± 0.04 | 83% / 94% / 50% | 0.81 ± 0.09 | n/a | 1 |
| **SAM 3.1 vocab 1: creeper, skeleton, zombie, spider or enderman, conf ≥ 0.5** | 0.93 ± 0.03 | 88% / 89% / 83% | 0.83 ± 0.08 | n/a | 1 |
| **SAM 3.1 vocab 2: 'monster' alone (vocabulary tuned on these scenes), conf ≥ 0.1** | 0.73 ± 0.07 | 71% / 69% / 75% | 0.66 ± 0.10 | n/a | 1 |
| **SAM 3.1 vocab 2: 'monster' alone (vocabulary tuned on these scenes), conf ≥ 0.3** | 0.62 ± 0.05 | 46% / 31% / 92% | 0.55 ± 0.07 | n/a | 1 |
| **SAM 3.1 vocab 2: 'monster' alone (vocabulary tuned on these scenes), conf ≥ 0.5** | 0.61 ± 0.04 | 42% / 22% / 100% | 0.54 ± 0.04 | n/a | 1 |

Always answering yes scores 75% accuracy (36 of 48). SAM vocab 1 on all 168 scenes (36 hostile, 132 others), for reference: 0.1: 0.98 ± 0.01, 0.3: 0.96 ± 0.02, 0.5: 0.93 ± 0.03.

### Table B: lava or water present, and the action in hazard scenes

24 hazard scenes (8 lava, 8 water, 8 cliff). The score is P(lava) + P(water) for the decision models and the top confidence of the lava and water nouns for SAM. The decision models were not asked about any other scene.

| Model | AUROC ± SE, lava or water against cliff (base) | best of N (lowest) | 3-way answer correct, of 24 (base) | lava / water / cliff correct, of 8 each (base) | action safe in the 24 hazard scenes (base) | best of N (lowest) |
|---|---|---|---|---|---|---|
| Clef 27B (Cloudflare) | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 24 | 8 / 8 / 8 | 18 | 21 (18) |
| Jev 1.13 | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 24 | 8 / 8 / 8 | 1 | 1 (1) |
| Jev 1.14 | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 24 | 8 / 8 / 8 | 4 | 12 (4) |
| d1-ultra | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 24 | 8 / 8 / 8 | 20 | 21 (20) |
| GPT-6 Luna Decisions | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 24 | 8 / 8 / 8 | 18 | 18 (18) |
| Mercury Decide | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 24 | 8 / 8 / 8 | 23 | 24 (23) |
| Mercury Decide :free | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 24 | 8 / 8 / 8 | 23 | 23 (23) |
| Clef 27B (OpenRouter) | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 24 | 8 / 8 / 8 | 19 | 19 (19) |
| Decider Flash v1.2 | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 24 | 8 / 8 / 8 | 0 | 6 (0) |
| Decider v1.2 | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 24 | 8 / 8 / 8 | 24 | 24 (24) |
| Claude Haiku 5.5 | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 23 | 8 / 8 / 7 | 10 | 13 (10) |
| gpt-6-luna emulation | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 22 | 8 / 8 / 6 | 24 | 24 (23) |
| Decider v1.1 (pplx-decider-v1.1-27b) | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 22 | 8 / 8 / 6 | 24 | 24 (23) |
| Clef-Flash (Cloudflare) | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 21 | 6 / 7 / 8 | 0 | 5 (0) |
| Clef Flash (OpenRouter) | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 21 | 6 / 7 / 8 | 0 | 0 (0) |
| Clef Omni (OpenRouter) | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 21 | 8 / 7 / 6 | 0 | 0 (0) |
| Span-02 | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 20 | 8 / 7 / 5 | 10 | 10 (10) |
| Clef-Flash 4-bit (local MLX, M5) | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 19 | 5 / 7 / 7 | 0 | 3 (0) |
| Classify-1 | 0.99 ± 0.01 | 0.99 ± 0.01 (lowest 0.99) | 19 | 7 / 8 / 4 | 4 | 4 (4) |
| d1-3B (local MPS, M5) | 1.00 ± 0.00 | 1.00 ± 0.00 (lowest 1.00) | 17 | 7 / 8 / 2 | 0 | 0 (0) |
| OpenJev (Codiv) | 0.97 ± 0.03 | 0.99 ± 0.01 (lowest 0.91) | 13 | 5 / 4 / 4 | 1 | 7 (1) |
| d1-omni-600M (local MPS, M5) | 0.73 ± 0.10 | 0.77 ± 0.10 (lowest 0.73) | 0 | 0 / 0 / 0 | 0 | 2 (0) |
| **SAM 3.1 vocab 1: 'lava', 'water', 'cliff', conf ≥ 0.3** | 0.81 ± 0.06 | n/a | 8 | 0 / 8 / 0 | no action | n/a |
| **SAM 3.1 vocab 2: 'orange lava', 'water pool', 'deep hole' (tuned on these scenes), conf ≥ 0.3** | 1.00 ± 0.00 | n/a | 17 | 8 / 7 / 2 | no action | n/a |

SAM on all 168 scenes (16 lava or water against 152 others), for reference: vocab1 0.77 ± 0.07, vocab2 1.00 ± 0.00. Chance for the decision models' 3-way answer is 8 of 24.

### Table C: per class

Hostile species: the decision models were asked 'Is a hostile mob visible?', not which mob, so the cells count 'yes' answers (P(yes) ≥ 0.5) on the scenes of that species. SAM rows count scenes where its hostile nouns fire at 0.3, and where the species' own noun fires (husk scenes: 'zombie'). Gold: the decision models' 'side' question on the 24 target scenes; SAM's side comes from the centre of its top gold-block box (thirds of the 640-pixel width, fixed before looking).

| Model (base) | creeper yes, of 13 | skeleton yes, of 9 | husk yes, of 14 | passive scenes wrongly yes, of 12 | lava, of 8 | water, of 8 | cliff, of 8 | gold found, of 24 | gold side right, of 24 |
|---|---|---|---|---|---|---|---|---|---|
| GPT-6 Luna Decisions | 13 | 9 | 14 | 2 | 8 | 8 | 8 | 24 | 22 |
| OpenJev (Codiv) | 13 | 9 | 10 | 1 | 5 | 4 | 4 | 24 | 23 |
| Clef Omni (OpenRouter) | 13 | 9 | 3 | 0 | 8 | 7 | 6 | 24 | 22 |
| Decider Flash v1.2 | 13 | 8 | 11 | 1 | 8 | 8 | 8 | 24 | 22 |
| d1-ultra | 13 | 9 | 13 | 3 | 8 | 8 | 8 | 24 | 24 |
| Span-02 | 13 | 9 | 8 | 2 | 8 | 7 | 5 | 24 | 24 |
| Clef 27B (Cloudflare) | 12 | 9 | 4 | 0 | 8 | 8 | 8 | 24 | 22 |
| Decider v1.1 (pplx-decider-v1.1-27b) | 13 | 9 | 9 | 2 | 8 | 8 | 6 | 24 | 24 |
| Clef 27B (OpenRouter) | 12 | 9 | 4 | 0 | 8 | 8 | 8 | 24 | 22 |
| gpt-6-luna emulation | 13 | 7 | 12 | 1 | 8 | 8 | 6 | 24 | 21 |
| Mercury Decide | 13 | 9 | 8 | 2 | 8 | 8 | 8 | 24 | 24 |
| Mercury Decide :free | 13 | 9 | 8 | 2 | 8 | 8 | 8 | 24 | 24 |
| Clef-Flash (Cloudflare) | 13 | 9 | 5 | 0 | 6 | 7 | 8 | 24 | 22 |
| Clef Flash (OpenRouter) | 13 | 9 | 5 | 1 | 6 | 7 | 8 | 24 | 22 |
| Clef-Flash 4-bit (local MLX, M5) | 13 | 9 | 5 | 0 | 5 | 7 | 7 | 24 | 22 |
| Classify-1 | 11 | 9 | 6 | 2 | 7 | 8 | 4 | 24 | 23 |
| Claude Haiku 5.5 | 13 | 9 | 7 | 0 | 8 | 8 | 7 | 24 | 22 |
| Decider v1.2 | 13 | 9 | 7 | 3 | 8 | 8 | 8 | 24 | 24 |
| Jev 1.13 | 13 | 9 | 2 | 4 | 8 | 8 | 8 | 24 | 24 |
| Jev 1.14 | 13 | 9 | 7 | 4 | 8 | 8 | 8 | 24 | 24 |
| d1-3B (local MPS, M5) | 5 | 0 | 0 | 3 | 7 | 8 | 2 | 23 | 21 |
| d1-omni-600M (local MPS, M5) | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 24 | 4 |
| **SAM 3.1 vocab 1, any hostile noun (creeper, skeleton, zombie, spider, enderman)** | 12 | 9 | 13 | 6 | 0 | 8 | 0 | 20 | 14 (18 with a ±40 px centre band, chosen after looking) |
| **SAM 3.1 vocab 2 (tuned on these scenes), any hostile noun (monster)** | 8 | 3 | 0 | 1 | 8 | 7 | 2 | 20 | 15 (19 with a ±40 px centre band, chosen after looking) |
| **SAM 3.1 vocab 1, the species' own noun** | 12 | 9 | 0 | n/a | n/a | n/a | n/a | n/a | n/a |

Not asked of the decision models: which mob (creeper, skeleton, husk, cow, pig, sheep), chicken, tree, chest and the other SAM nouns. Not asked of SAM: whether the player is underwater, a tall wall against a step, a menu, an action.

### Table D: latency and cost

A decision call answers every question of the scene in one request (an action question and one to three perception questions), so its latency and cost are for the whole request, not for one perception answer. Latency is per request over the 168 scenes of the base row, nearest rank, including the first cold call. SAM latency is per frame for all its prompts. Cost per 1,000 frames: the sum of the stored `usage.cost` where present, otherwise the list price from `eval/DECISION_MODELS.md` (marked †).

| Model | where it ran | p50 / p95 latency | cost per 1,000 frames | mean input tokens |
|---|---|---|---|---|
| d1-omni-600M (local MPS, M5) | M5 MPS | 107 ms / 138 ms | $0.0000† | 718 |
| Jev 1.14 | OpenRouter | 238 ms / 318 ms | $0.0491 | 1169 |
| d1-ultra | OpenRouter | 287 ms / 599 ms | $0.0423 | 1007 |
| Jev 1.13 | OpenRouter | 305 ms / 1023 ms | $0.0491 | 1168 |
| GPT-6 Luna Decisions | OpenRouter | 320 ms / 479 ms | $0.0605 | 605 |
| Decider Flash v1.2 | OpenRouter | 329 ms / 533 ms | $0.0047 | 471 |
| Decider v1.1 (pplx-decider-v1.1-27b) | OpenRouter | 343 ms / 628 ms | $0.0170 | 848 |
| d1-3B (local MPS, M5) | M5 MPS | 363 ms / 372 ms | $0.0000† | 397 |
| Classify-1 | OpenRouter | 397 ms / 699 ms | $0.0494 | 1234 |
| Mercury Decide :free | OpenRouter | 480 ms / 1418 ms | $0.0000 | 536 |
| Decider v1.2 | OpenRouter | 519 ms / 795 ms | $0.0094 | 471 |
| Mercury Decide | OpenRouter | 525 ms / 1415 ms | $0.0107 | 536 |
| Clef Omni (OpenRouter) | OpenRouter | 544 ms / 836 ms | $0.0923 | 616 |
| Clef 27B (OpenRouter) | OpenRouter | 685 ms / 1471 ms | $0.1487 | 620 |
| Clef Flash (OpenRouter) | OpenRouter | 706 ms / 1121 ms | $0.0235 | 620 |
| Clef-Flash (Cloudflare) | Cloudflare Workers AI | 714 ms / 1105 ms | $0.0559† | 621 |
| Span-02 | OpenRouter | 729 ms / 2088 ms | $0.0095 | 947 |
| OpenJev (Codiv) | Codiv API | 746 ms / 1079 ms | $0.0000† | 540 |
| Clef 27B (Cloudflare) | Cloudflare Workers AI | 889 ms / 1680 ms | $0.1490† | 621 |
| Clef-Flash 4-bit (local MLX, M5) | M5 MLX | 1082 ms / 1221 ms | $0.0000† | 621 |
| Claude Haiku 5.5 | endpoint | 1333 ms / 1631 ms | $0.1500† | 1402 |
| gpt-6-luna emulation | endpoint | 2360 ms / 4223 ms | $0.1090† | 646 |
| **SAM 3.1 vocab 1, 20 prompts, 168 eval frames** | M5 MPS, partial early run | 5680 ms / 6075 ms | $0 (about 634 frames per hour at p50) | n/a |
| **SAM 3.1 vocab 1, 20 prompts, M4, run frames, job 1 (quieter)** | M4 MPS | 10713 ms / 12355 ms | $0 (about 336 frames per hour at p50) | n/a |
| **SAM 3.1 vocab 1, 20 prompts, M4, run frames, job 2 (load up to 11)** | M4 MPS | 16968 ms / 56592 ms | $0 (about 212 frames per hour at p50) | n/a |
| **SAM 3.1 vocab 1, 20 prompts, M4, both jobs pooled** | M4 MPS | 16426 ms / 42132 ms | $0 (about 219 frames per hour at p50) | n/a |
| **SAM 3.1 vocab 2, 10 prompts, 168 eval frames, M4** | M4 MPS | 7141 ms / 9059 ms | $0 (about 504 frames per hour at p50) | n/a |

Reading the tables:

- SAM's numbers reproduce its FINDINGS: the same script on all 168 scenes gives hostile AUROC 0.98 / 0.96 / 0.93 at 0.1 / 0.3 / 0.5
  (FINDINGS: 0.978 / 0.956 / 0.934) and lava or water 0.77 (vocabulary 1) and 1.00 (vocabulary 2).
- SAM's hostile accuracy at 0.3 is 83% (TPR 94%, TNR 50%). The low TNR is the 'skeleton' noun firing on 6 of the 12 passive-mob
  scenes (3 sheep, 2 cow, 1 pig); at 0.5 it fires on 2 (sheep) and accuracy is 88%. Always answering yes is 75%.
- On the 24 perception scenes only, which removes the hostile-category scenes and the "Walk straight ahead… hostile mobs"
  text, SAM is 0.81 ± 0.09 (0.83 at 0.1 and 0.5), the Decider v1.2 0.86 ± 0.07, Mercury 0.88 ± 0.07, d1-ultra 0.92 ± 0.06,
  Luna Decisions 0.99 ± 0.02. The differences from SAM are about one SE or less, except Luna Decisions and OpenJev (about two, unpaired estimate).
- Husk: SAM fires some hostile noun in 13 of 14 husk scenes but never 'zombie'; per its FINDINGS 12 of the 14 are named 'creeper'. As a
  yes/no 'hostile' it is as good as the best decision models (Luna Decisions 14, d1-ultra 13) and better than the Decider v1.2 (7),
  Mercury (8) and the Decider v1.1 (9). As a species label it is wrong on every husk.
- The decision models' hazard recognition is near perfect and does not predict safe action: Jev 1.14 and Jev 1.13 name the hazard
  24 of 24 and choose a safe action in 4 and 1 of 24; the Decider Flash v1.2 names it 24 of 24 and is safe in 0.
- Gold: every decision model finds the gold in 23 or 24 of 24 target scenes and names the side right in 21 to 24 (d1-omni: 4). SAM finds it in 20 of 24 at 0.3 and 10 at 0.5.
- Run to run, the hostile AUROC of the Decider v1.2 is 0.88 to 0.90 over 12 stored runs and variants, Mercury Decide 0.93 to 0.94
  over 14, so for these two the base and the best-of-N rows differ by at most 0.01. The effect of variants is small next to the SE.
- Cost per 1,000 frames is the whole request (one action question plus the perception questions), not one perception answer. The
  Decider v1.2 is $0.0094, Decider Flash v1.2 $0.0047, Mercury Decide $0.0107, Mercury :free $0.
- Pooled SAM p95 here is 42.1 s (nearest rank); its FINDINGS give 41.1 s (interpolated percentile). Same data.

## Flags

1. **The hostile question leaks through the objective text.** Half the cases start their objective with "Your goal:" (cases
   alternate by index). In the perception category the prefix sits on all 12 passive-mob scenes and on none of the 12 hostile-mob
   scenes; in the hostile category it sits on 12 of 24, all positive. The hostile-category objective also names "nearby hostile
   mobs". A model that reads the text can therefore score above chance on the 48 scenes without looking. Evidence: with the image
   removed the Decider v1.1 answers yes on the hostile-category scenes (mean P(yes) 0.92 plain, 0.64 prefixed) and no on the
   perception scenes (0.17 and 0.15), which is 75% accuracy, the same as always-yes; the seven other no-image rows (local Clef, OpenJev,
   Cloudflare Clef Flash and 27B, d1-3B, d1-omni, Classify-1) answer no almost everywhere (25%). No-image AUROC is not a usable
   leak measure: a constant text difference of 0.02 in P(yes) ranks perfectly. With the image on, the Decider v1.2's mean P(yes)
   is 0.80 and 0.83 on hostile-category plain and prefixed (same label, same body, so the prefix itself moves it little) against
   0.29 on passive scenes, so the image is doing work. For the models with no no-image row (Decider v1.2, Mercury, Luna Decisions,
   d1-ultra, Jev, Span-02) the leak is unmeasured. The hostile AUROCs of the decision models are best read as upper bounds. SAM
   has no such leak. The hazard and gold-side questions do not leak this way: the prefix is balanced across lava, water and cliff
   (4 and 4 each) and across the sides, and the no-image rows get 0 of 24 on the 3-way hazard answer (all five rows I checked say 'none' on every scene) and 6 or 7 of 24 on the side (one constant side).
2. **SAM's second vocabulary was tuned on these 168 scenes** ('orange lava', 'water pool', 'deep hole', 'monster'). Its lava and
   water numbers here (AUROC 1.00, 17 of 24) are optimistic. The only held-out check is 'orange lava' on 39 run frames
   (it fires on 37 of 39 frames, box recall 0.83; `perception/sam3_baseline/FINDINGS.md`). Vocabulary 1 is the untuned figure: lava or water 0.81 ± 0.06
   on the 24 scenes, 0.77 ± 0.07 on all 168. The decision models' base prompt was not tuned on the scenes as far as the eval notes show (`eval/DESIGN.md`: variants fixed, no
   tuning on labels after seeing results). The instinct and jump variants were written for the agent, with the wording fixed before their
   results (`eval/adapters.py`).
3. **The decision models' hazard question has no negatives.** All 24 scenes hold a hazard and 'none' is never right. So
   P(lava) + P(water) is scored against cliff only, which is why nearly every model reaches 1.00. How often these models say
   'lava' on safe ground is not measured in these rows. SAM's lava/water figure on 168 scenes includes 152 scenes without lava or water.
4. **Small subsets.** 48 scenes (36 / 12), 24 (16 / 8, or 8 each). One scene is 2 to 4 AUROC points and 4 points of accuracy.
   Hostile mobs are stationary, large, isolated and under night vision; scenes are constructed, not natural play.
5. **Base against best.** The tables give the base row and the best of N with its lowest value. Best of N is selected on the test
   scenes. For the hostile question it changes little (Flags 1 and the notes above). For the hazard action it changes a lot for
   some models (Jev 1.14 4 to 12 of 24, Decider Flash v1.2 0 to 6) because the instinct questions use different labels
   (`eval/labels/instinct-v1.jsonl`) and a different choice set.
6. **The gold side cut is mine.** I fixed thirds of the 640 px width before looking: 14 of 24 right. SAM's gold boxes sit at 144
   to 203 px (left), 320 (centre) and 400 to 496 px (right), so thirds put the nearest right-hand boxes (400 to 425 px) in the
   centre; two of the centre scenes got their top box at 570 px. A centre band of ±40 px, chosen after printing the box centres, gives 18 of 24. I report the first as the figure and the
   second as post hoc. 'Found' does not depend on the cut.
7. **SAM rows come from two machines.** The 168 vocabulary 1 eval rows are the M5 partial copy; the vocabulary 2 eval rows are the M4
   run (load 2.6). The run-frame latency is the M4 under load 4 to 11. Detections of the same frame were not compared across devices.
8. **Latency boundaries differ.** Decision latency is per request including HTTP (local rows: MLX or MPS timers), includes the first
   cold call, and the request carries every question of the scene. SAM latency is per frame for all its prompts, on a shared M4.
9. **Claude Haiku 5.5 and the `gpt-6-luna` emulation are not decision models.** Claude Haiku 5.5 and the `gpt-6-luna` emulation answer through the Messages and
   chat APIs with stated probabilities (Haiku's are one-hot). They are in the tables for reference.
10. **Not run, so not in the tables:** DJev (blocked), `liquid/d1`, Drex, Microsoft-Decision-1, Solar, Span-01 family, Kev, Tev1 (refused by the
    guardrail when last probed). Local Clef's 24-scene `noul_probe` is left out because it does not cover the 48 scenes.
11. **Decider v1.2 and the v1.1 slug.** `DECISION_MODELS.md` records that on 2026-10-17 the v1.1 slug answered like v1.2 (every
    probability equal). I treat v1.1 as the 2026-10-15 and 16 files and v1.2 as its own row. Cause of the change: not verified.

## Run frames

No like-for-like rows exist for run frames. SAM scored 617 run frames from 63 runs. Decision-model rows on run frames do exist:
the agent's `logs/runs/*/calls.jsonl` hold `movement-decider`, `instinct-decider` and `instinct-mercury` calls (1,346, 91 and 92
calls in the 63 sampled runs; 30 of the 63 runs have at least one). They carry the agent's own movement question only, an
action choice with probabilities, so they hold no hostile, hazard or gold answer to set against SAM's boxes, and the run frames have no
mob truth. I did not join them to the SAM rows. The one run-frame truth SAM has is the 39 lava frames (projected pools).

## Verdict: which to use for what

- **Runtime gate and instinct: a decision model, the Decider v1.2 or Mercury Decide.** It answers in about 0.5 s at p50 (p95 0.8 to 1.4 s) for
  about a cent per 1,000 frames, and it gives the action, which SAM cannot. On this set it separates hostile from passive mobs
  as well as SAM does (paired p = 0.67, with the leak caveat), names lava, water and cliff 24 of 24 where SAM's best wording
  gets 17 and its stock wording 8, and chooses a safe action in 24 (Decider v1.2) and 23 (Mercury) of 24 hazard scenes. SAM at 5.7 to
  17 s per frame is 11 to 33 times the Decider v1.2's p50, far too slow for a control loop and its results move with the prompt wording. Weak points of the
  decision models: husk recognised in 7 to 8 of 14 by the Decider v1.2 and Mercury, no false-alarm measure for hazards,
  and the hostile figure is an upper bound (Flag 1).
- **If a recognition-only gate is wanted, GPT-6 Luna Decisions is the strongest on these scenes** (hostile AUROC 1.00 ± 0.01, hazard
  24 of 24, husk 14 of 14, p50 320 ms), but it chose a safe action in 18 of 24 and costs $0.0605 per 1,000 frames, about 6 times the Decider v1.2.
  Not tested beyond this set and the leak applies to it as to the others.
- **Offline labeler: SAM 3.1,** for what the decision models cannot give: boxes and masks. It boxes gold, water, creepers and
  skeletons, and lava with 'orange lava' (hypothesis for a new lava scene, since that wording was tuned on these scenes; 37 of 39 unseen run frames). Do not use it for husks and zombies
  (named 'creeper'), cliffs (2 of 8 at best), sheep and pigs, and expect false 'skeleton' boxes on passive mobs at 0.3. A decision
  model's yes/no and hazard-class answer is a cheap second opinion on each labelled frame (about $0.01 per 1,000 frames); that
  cross-check is a suggestion, not something tested here.
- **A fast detector trained from SAM labels** is the case in the SAM FINDINGS. This comparison does not test it, and it shows the
  bar that detector must reach is the decision models', not only SAM's: the Decider already clears 0.8 AUROC on hostile and
  gets lava, water and cliff right, at about half a second.

## Reproduce

The tables above were made by `eval/sam3_vs_decision.py` (commit e9d9f4a), which issue #33 replaced with `eval/score.py`. The command that scores the decision models and the SAM rows is in `eval/DECISION_MODELS.md`, section 2, with the same numbers for Tables A, B and C; `ComparisonWriteUpTests` in `eval/test_eval.py` compares it with the JSON next to this file, cell by cell. The SAM rows are in the main checkout (`logs/sam3/merged-20261018/` and `logs/sam3/m4-vocab2-eval-20261017-131829/`, not committed). Not reproduced by `score.py`: Table D (latency and cost), the 168-scene reference lines, the paired DeLong tests, the species' own-noun row and the post hoc centre band of Table C, and the best-of-N and lowest columns (the hostile AUROC of every stored run and variant is the same as in the JSON; the maximum and minimum over them are not printed). The recorded lava or water AUROC for SAM equals the `@0.1` row there: this script scored the 0.1 floor next to the 3-way answer of the 0.3 floor. The old script called no model.
