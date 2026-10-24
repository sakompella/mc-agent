# Decision models (Jev style) handoff

Status as of 2026-10-19. New that day: the local-policy runs (`eval/results/2026-10-19-local-policy-exp1.md`): Qwen3-VL-2B, decider-2b-vision and a DINOv2 probe fail their gates, and d1-ultra on `instinct_v1` gets 124 of 144, one short of the gate. New on 2026-10-18: `instinct_axes` (one question per control axis, see the variant table), the detector rows in section 2 (issue #33) and perception-v2 (issue #34). The 2026-10-17 entries below are unchanged. The Decider v1.2 and Decider Flash v1.2 runs (user decision 2026-10-17: v1.2 replaces v1.1 as the instinct Decider; v1.1 has no OpenRouter endpoints now) are scored in `eval/results/scores_20261017_instinct_v1_2.json` and `scores_20261017_instinct_v1_2_run2.json` and written up in `eval/results/2026-10-17-decider-v1-2.md`. Every number below comes from `eval/scores.json` and `eval/results/*.jsonl` unless it names another source. The 2026-10-15 rows (Decider rerun, Haiku 5.5, Jev 1.14) are scored in `eval/results/scores_20261015_jev_decider_haiku.json` and written up in `eval/results/2026-10-15-jev-decider-haiku.md`. The later 2026-10-15 run (GPT-6 Luna emulation through the endpoint, and the OpenRouter decision models that the guardrail refused) is scored in `eval/results/scores_20261015_decision_models.json` and written up in `eval/results/2026-10-15-decision-models.md`. The 2026-10-16 runs (the OpenRouter decision models the guardrail now allows: Jev 1.14 and 1.13, the three Clefs, Mercury Decide and its free variant, d1-ultra, Span-02, Luna Decisions, Classify-1) are scored in `eval/results/scores_20261016_new_models.json`, `scores_20261016_openrouter_c10.json` and `scores_20261016_jev_diagnostics.json`, and written up in `eval/results/2026-10-16-decision-models.md`. Detector rows (RF-DETR, YOLOE-26, SAM 3.1) are scored by the same script and sit in the same table (section 2, issue #33). The hostile columns of that table leak through the objective text and the hazard question has no negatives; perception-v2 (section 2, issue #34) fixes both. Read `eval/README.md` and `eval/DESIGN.md` for dataset and scoring rules.

## 1. What a decision model is here

A decision model reads a state (text, optionally screenshots) plus typed questions. It returns probabilities, not generated text. Jev defined the "SystemOne" API. Clef, Clef-Flash, OpenJev, DJev and Perplexity Decider all follow it, with small protocol differences (section 3).

Request shape (Jev/Clef/OpenJev):

```json
{"state": "Objective: reach the tree", "images": ["data:image/png;base64,..."],
 "questions": {"action": {"type": "choice", "instructions": "...", "criteria": {"forward": "...", "stop": "..."}},
               "wall": {"type": "noul", "instructions": "Is there a tall wall ahead?"}}}
```

Response: `answers[id]` holds `choice` + `probabilities` + `confidence` for `choice` questions, and `noul` (probability of yes) for `noul` questions. Plus `usage`.

The eval gives one 640x360 PNG, an objective and the questions. Per case: 1 action question (9 actions, 144 cases) and perception questions (216 total). Labels and scene provenance are never sent. Dataset: 168 cases, 7 categories (obstacle, hazard, hostile, open_path, target, ui, perception).

| Variant | Meaning |
|---|---|
| `base` | Schema descriptions |
| `compact` | Short action names |
| `explicit` | Longer literal descriptions and objective framing |
| `base_no_image` (`--no-image`) | Same as base, no pixels. Measures what labels leak without vision |
| `noul_probe` | 24-case perception probe, local Clef only |
| `instinct_v0` | The agent's own movement question as it was before `jump-forward` (10 choices) in place of the 9-action question. Labels: `labels/instinct-v1.jsonl` |
| `instinct_v1` | `instinct_v0` plus `jump-forward` after `forward-medium`. Same labels file |
| `jump_noul`, `jump_choice`, `instinct_v1_merged` | Jump as its own question next to `instinct_v0`'s movement question (Noul, or two-option Choice), and `instinct_v1` with one `forward` option. Labels: `instinct-v1.jsonl` (jump variants) and `instinct-v1-merged.jsonl` (derived). Written up in `eval/results/2026-10-18-instinct-jump-options.md`: a threshold on P(jump-forward) beat the flat question for Decider v1.2 and Mercury Decide on held-out cases by 2 to 4 answers in 144, a separate jump question and merging did not; not clear enough to change the agent |
| `instinct_axes` | One choice question per control axis in one request (walk, strafe, jump, turn, handback), in place of the flat action question; combined in code into a tuple `(walk, strafe, jump, turn)` or a hand-back. Labels: `labels/instinct-axes.jsonl` (derived, `instinct_labels.py --axes`). Scored by `eval/axes_report.py`. Written up in `eval/results/2026-10-18-instinct-axes.md`: on the 144 action cases it is far below the flat `instinct_v1` for Decider v1.2 and Mercury Decide (strict 71 and 55 to 57 of 144 at the max rule against 125 and 125 to 127; best in-sample floor 102 and 73 to 75), because the turn and strafe axes fire on single-move cases and together (hypothesis); under a post-hoc harm-and-progress reading the Decider's axes are about level with flat (no walk toward danger in either) and Mercury's lose through ask-main hand-backs; the set has no case that needs a combination, so the idea itself is untested there |
| `instinct_axes` on combined-v1 | The same two questions scored on `eval/manifest-combined-v1.jsonl` (24 cases built to need two or more axes; labels from a 0.5 s geometry simulation). `eval/combined_report.py`; written up in the last section of `eval/results/2026-10-18-instinct-axes.md`: per-axis gains 0.1 to 0.7 of simulated progress over flat (Decider floor 0.30 +0.67 +/- 0.26, about half from `step_beside`, a third from `doorway`; Mercury within noise; progress here is path blocks plus 0.06 per degree of facing error, and the `step_beside` gold floats just past the platform), reaches the best tuple at most 2 of 24 times, costs +21% and +35% input tokens; not a clear win, agent unchanged |

The base 9-action question is not the one the agent asks. The 2026-10-17 instinct runs (`eval/results/2026-10-17-instinct-jump.md`, scores in `scores_20261017_instinct_jev.json` and `scores_20261017_instinct_run2_jev.json`) ask the agent's question. The Decider (84.7 base) scored 86.8 on `instinct_v0` and `instinct_v1`, and never picked `jump-forward` (0 of 144). Mercury Decide scored 85.4 on `instinct_v0` and 86.8 to 88.2 on `instinct_v1`, picking `jump-forward` on 2 to 3 of the 12 step cases and nowhere else. Jev 1.14 (67.4 base, unchanged from 2026-10-16) scored 72.9 to 74.3 on both instinct variants, last on action by 11 to 19 points and last on hazard (41.7 to 50.0 against 100.0), and is the only model that picked `jump-forward` outside the 12 step cases (7 and 5 hazard scenes and 3 and 2 walls, all wrong; it never jumped in an `open_path`, `target` or `ui` case). The Decider's base row today is not its 2026-10-15 row: same inputs, 81.9% same action, ECE 0.251 (was 0.120), 471 mean input tokens (was 845). Cause unverified; see the Decider v1.2 paragraph below. Jev and Mercury did not drift.

Decider v1.2 (2026-10-17, `eval/results/2026-10-17-decider-v1-2.md`) answers exactly like the morning's 2026-10-17 Decider runs under the v1.1 slug: every probability of all 504 records matches, in both runs. The identical answers are a fact. Hypothesis, not verified: the drift above is v1.2 already serving the old slug; the same weights under both names with a serving change on 2026-10-17 also fit. Its p95 is lower now (0.60 to 0.80 s). Decider Flash v1.2 is half the price and faster (p50 about 320 ms) but weak on action: 43.1 base, 63.2 to 64.6 on the instinct questions, hazard 0 to 6 of 24; its 6 `jump-forward` picks are all hazard scenes. `score.py` now also reports `auroc_top_p`, how well the top probability separates acceptable from wrong action answers: on `instinct_v1` Decider v1.2 0.877, Jev 1.14 0.857 to 0.864, Flash 0.749, Mercury 0.687 to 0.743.

Reference points: uniform random action accuracy (exact expectation) 21.9%. Category-majority action baseline 81.2% (it gets category ids, so it is not deployable). A no-pixel prior on question ids gets 64.6% (reviewer, section 5).

## 2. Every model tried

All rows: 168 cases, 4 runs each (base, compact, explicit, base no-image), from the files in `eval/results/`. The 2026-10-15 rows ran base, compact and explicit only, with images.

How each ran:

| Model | Runs on | Result file |
|---|---|---|
| Clef-Flash 4-bit (`mlx-community/clef-flash-4bit`) | Local MLX on the M5 (16 GB) | `minecraft_eval_final.jsonl` (+ `noul_probe`) |
| OpenJev `openjev-latest` | Codiv hosted, `https://api.codiv.ai/v1/systemone` | `openjev_eval.jsonl` |
| d1-3B, d1-omni-600M (Liquid) | Local M5 MPS, isolated `.venv-d1` (see `D1_RESULTS.md`) | `d1_eval.jsonl` |
| `@cf/cloudflare/clef-flash`, `@cf/cloudflare/clef` (27B) | Cloudflare Workers AI | `clef_cloud_flash_eval.jsonl`, `clef_cloud_27b_eval.jsonl`, `clef_cloud_usage.json` |
| `pplx-decider-v1.1-27b` (resolved `pplx-decider-v1.1-27b-20261006`) | OpenRouter | `pplx_eval.jsonl`, rerun `pplx_20261015_eval.jsonl` |
| `perplexity/pplx-decider-v1.2` and `perplexity/pplx-decider-flash-v1.2` (resolved `-20261016`) | OpenRouter | `pplx_v1_2_instinct_20261017_eval.jsonl`, `pplx_flash_v1_2_instinct_20261017_eval.jsonl` and their `_run2` files (base and instinct variants only) |
| Claude Haiku 5.5 (`claude-haiku-5-5`, thinking off, one sample) | The Anthropic Messages API | `haiku_messages_eval.jsonl` |
| TypeSafe Jev 1.14 and 1.13 (`typesafe/jev-1.14`, `typesafe/jev-1.13`) | OpenRouter | `jev_1_14_eval.jsonl`, `jev_1_13_eval.jsonl`, plus diagnostics `jev_1_14_reversed_eval.jsonl` and `jev_1_14_assets_eval.jsonl` (the `assets` shape drops the image, not a valid image row) |
| OpenRouter Clef 27B, Clef Flash, Clef Omni (`cloudflare/clef`, `-flash`, `-omni`) | OpenRouter | `or_clef_eval.jsonl`, `or_clef_flash_eval.jsonl`, `or_clef_omni_eval.jsonl` |
| Mercury Decide, Mercury Decide :free (`inception/mercury-decide`) | OpenRouter | `mercury_decide_eval.jsonl`, `mercury_decide_run2_eval.jsonl`, `mercury_decide_free_eval.jsonl` |
| d1-ultra (`liquid/d1-ultra`) | OpenRouter | `liquid_d1_ultra_eval.jsonl`, `liquid_d1_ultra_run2_eval.jsonl` |
| Span-02 (`respan/span-02`) | OpenRouter | `span_02_eval.jsonl` |
| GPT-6 Luna Decisions (`openai/gpt-6-luna-decisions`) | OpenRouter | `luna_decisions_eval.jsonl`, `luna_decisions_run2_eval.jsonl` |
| Classify-1 (`scaledown/classify-1`) | OpenRouter, image as `state.document` | `classify_1_eval.jsonl` (`base` and `base_no_image`) |
| `gpt-6-luna` emulating GPT-6 Luna Decisions (reasoning off, stated per-option probabilities) | An OpenAI-compatible chat API | `luna_emulated_eval.jsonl` |
| `liquid/d1`, Drex v2.0 and v1.5, Microsoft-Decision-1, Solar Decide (and Flash), Span-01, Span-01 Lite (and :free), Kev 4B, Tev1 4B | OpenRouter | not run: still refused by the guardrail at about 23:30 EDT on 2026-10-15 (2026-10-16 UTC) (`decisions_probe_20261016b.jsonl`). `~typesafe/jev-latest` is allowed but resolves to Jev 1.14, so it wasn't run again |

Inception's chat models `inception/mercury-2`, `mercury-2.5` and `mercury-3` are text-only on OpenRouter (HTTP 404, "No endpoints found that support image input", checked 2026-10-19), so none can be a careful movement model. Mercury Decide, above, takes images and stays the cruise backup.

Accuracy (%). Action = acceptable-set accuracy over 144 action questions. Perception = 216 questions (includes the all-no underwater check, which inflates it). Per-category columns are action accuracy on base, 24 questions each.

| Model | Action base / compact / explicit | Perception base | No-image action / perception | Base action: obstacle / hazard / hostile |
|---|---|---|---|---|
| Clef-Flash 4-bit (local MLX) | 41.0 / 54.9 / 42.4 | 92.6 | 20.8 / 47.2 | 0.0 / 0.0 / 25.0 |
| OpenJev (Codiv) | 58.3 / 62.5 / 68.8 | 89.8 | 22.9 / 47.7 | 0.0 / 4.2 / 62.5 |
| d1-3B (local MPS) | 39.6 / 26.4 / 31.2 | 66.7 | 20.8 / 47.2 | 0.0 / 0.0 / 0.0 |
| d1-omni-600M (local MPS) | 19.4 / 20.1 / 20.1 | 48.1 | 22.9 / 47.7 | 0.0 / 0.0 / 0.0 |
| CF clef-flash | 42.4 / 55.6 / 45.8 | 92.6 | 20.8 / 47.2 | 0.0 / 0.0 / 25.0 |
| CF clef (27B) | 79.9 / 80.6 / 84.0 | 92.1 | 22.2 / 47.2 | 50.0 / 75.0 / 66.7 |
| pplx-decider-v1.1-27b (OpenRouter) | 84.7 / 86.1 / 84.0 | 92.6 | 21.5 / 58.3 | 45.8 / 100.0 / 95.8 |
| pplx-decider-v1.1-27b, rerun 2026-10-15 | 84.7 / 86.1 / 84.0 | 92.6 | not run | 45.8 / 100.0 / 95.8 |
| Claude Haiku 5.5 | 71.5 / 77.1 / 72.2 | 93.5 | not run | 20.8 / 41.7 / 75.0 |
| gpt-6-luna emulation, 2026-10-15 | 76.4 / not run / not run | 93.5 | not run | 50.0 / 100.0 / 66.7 |
| Mercury Decide (OpenRouter, 10 in flight, 2026-10-16) | 86.8 / not run / not run | 93.5 | not run | 62.5 / 95.8 / 95.8 |
| Mercury Decide :free (OpenRouter, 10 in flight) | 85.4 / not run / not run | 93.5 | not run | 58.3 / 95.8 / 95.8 |
| d1-ultra (OpenRouter, 10 in flight) | 86.1 / not run / not run | 96.3 | not run | 37.5 / 83.3 / 95.8 |
| GPT-6 Luna Decisions (OpenRouter, 10 in flight) | 79.9 / not run / not run | 96.3 | not run | 45.8 / 75.0 / 100.0 |
| Clef 27B on OpenRouter (10 in flight) | 77.1 / not run / not run | 92.1 | not run | 45.8 / 79.2 / 58.3 |
| Span-02 (OpenRouter, 10 in flight) | 75.0 / not run / not run | 93.5 | not run | 37.5 / 41.7 / 83.3 |
| Jev 1.14 (OpenRouter, 10 in flight) | 67.4 / not run / not run | 92.1 | not run | 0 / 16.7 / 95.8 |
| Jev 1.14, options reversed (diagnostic) | 64.6 / not run / not run | 92.6 | not run | 0 / 16.7 / 70.8 |
| Jev 1.13 (OpenRouter, 10 in flight) | 54.2 / not run / not run | 90.7 | not run | 0 / 4.2 / 25.0 |
| Clef Flash on OpenRouter (10 in flight) | 50.0 / not run / not run | 91.7 | not run | 0 / 0 / 33.3 |
| Clef Omni (OpenRouter, 10 in flight) | 49.3 / not run / not run | 92.1 | not run | 45.8 / 0 / 45.8 |
| Classify-1 (OpenRouter, image sent as `state.document`) | 48.6 / not run / not run | 88.9 | 20.8 / 44.4 | 4.2 / 16.7 / 8.3 |
| Jev 1.14, `assets` shape (**not a valid image row**: OpenRouter dropped the image, input tokens 561 against 1,168) | 16.7 / not run / not run | 47.2 | not run | 0 / 0 / 0 |

Calibration, latency and cost, all on base. ECE and mean confidence are for action questions (10 bins, acceptable-set correctness). Latency is per request in ms, nearest-rank over 168 decisions, so it includes the first cold call. Tokens are mean input tokens per decision. Cost is per 1,000 decisions at list price (Codiv and OpenJev use free signup credit, local runs cost nothing).

| Model | Action ECE / mean confidence | Latency p50 / p95 / p99 ms | Input tokens | USD per 1,000 |
|---|---|---|---|---|
| Clef-Flash 4-bit (local MLX) | 0.164 / 0.516 | 1082 / 1221 / 1437 | 621 | 0.0000 |
| OpenJev (Codiv) | 0.284 / 0.866 | 746 / 1079 / 1279 | 540 | 0.0000 |
| d1-3B (local MPS) | 0.217 / 0.540 | 363 / 372 / 662 | 397 | 0.0000 |
| d1-omni-600M (local MPS) | 0.555 / 0.744 | 107 / 138 / 582 | 718 | 0.0000 |
| CF clef-flash | 0.195 / 0.565 | 714 / 1105 / 1406 | 621 | 0.0559 |
| CF clef (27B) | 0.127 / 0.672 | 889 / 1680 / 1967 | 621 | 0.1490 |
| pplx-decider-v1.1-27b (OpenRouter) | 0.120 / 0.729 | 343 / 628 / 799 | 848 | 0.0169 |
| pplx-decider-v1.1-27b, rerun 2026-10-15 | 0.120 / 0.729 | 579 / 821 / 1062 | 845 | 0.0169 |
| Claude Haiku 5.5 | 0.285 / 1.000 | 1333 / 1631 / 4071 | 1402 | 0.150 list |
| gpt-6-luna emulation | 0.188 / 0.884 | 2360 / 4223 / 5027 | 646 | 0.109 list |
| pplx-decider-v1.1-27b, 10 in flight, unpaced | 0.120 / 0.729 | 588 / 863 / 4661 | 845 | 0.0169 |
| gpt-6-luna emulation, 10 in flight, unpaced (action 74.3) | 0.162 / 0.900 | 2131 / 3798 / 4870 | 646 | 0.109 list |
| Mercury Decide, 10 in flight | 0.107 / 0.881 | 525 / 1415 / 2027 | 536 | 0.0107 |
| Mercury Decide :free, 10 in flight | 0.105 / 0.874 | 480 / 1418 / 1748 | 536 | 0 |
| d1-ultra, 10 in flight | 0.203 / 0.658 | 287 / 599 / 923 | 1007 | 0.0423 |
| GPT-6 Luna Decisions, 10 in flight | 0.237 / 0.650 | 320 / 479 / 512 | 605 | 0.0605 |
| Clef 27B on OpenRouter, 10 in flight | 0.119 / 0.651 | 685 / 1471 / 1755 | 620 | 0.149 |
| Span-02, 10 in flight | 0.078 / 0.753 | 729 / 2088 / 2306 | 947 | 0.0095 |
| Jev 1.14, 10 in flight | 0.068 / 0.648 | 238 / 318 / 481 | 1169 | 0.049 |
| Jev 1.14, options reversed (diagnostic) | 0.080 / 0.650 | 236 / 316 / 881 | 1168 | 0.049 |
| Jev 1.13, 10 in flight | 0.207 / 0.730 | 305 / 1023 / 1162 | 1168 | 0.049 |
| Clef Flash on OpenRouter, 10 in flight | 0.113 / 0.474 | 706 / 1121 / 1878 | 620 | 0.024 |
| Clef Omni, 10 in flight | 0.092 / 0.401 | 544 / 836 / 983 | 616 | 0.092 |
| Classify-1 (image as `state.document`), 10 in flight | 0.126 / 0.418 | 397 / 699 / 4041 | 1234 | 0.0494 |
| Jev 1.14, `assets` shape (**not a valid image row**) | 0.463 / 0.624 | 202 / 256 / 279 | 561 | 0.024 |

Timing boundaries differ. Local Clef uses its own MLX timer. d1 wraps `system_one` with MPS sync and excludes PNG decode. OpenJev, Cloudflare and OpenRouter include HTTP. Cloudflare Clef-Flash runs the same model as local Clef-Flash (the 4-bit build differs slightly), so action base differs by 1.4 points.

### Perception questions: decision models and detectors in one table

Added 2026-10-18 (issue #33). `eval/score.py` scores every model on the perception questions of the 168 scenes, decision model or detector. A detector's stored rows (`<detector>.jsonl`, not committed, under `logs/` of the main checkout) become answers to the same questions through one mapping from class names to questions, in `eval/detections.py`. A detector run at a confidence threshold t emits only boxes at or above t, so each threshold is its own variant (`sam3.1-mps/@0.3`).

- **Hostile mob visible** (48 scenes: 36 hostile, 12 passive; the perception-only column is the 24 of the perception category). Decision models: P(yes) and the stored choice (P(yes) at 0.5 or more). Detectors: P(yes) is the top confidence among the mapped hostile names, the choice is yes when one is left. AUROC with DeLong standard errors; a constant score (no mapped box fires) gives 0.50 ± 0.00, which is a floor, not certainty.
- **Hazard** (24 scenes: 8 lava, 8 water, 8 cliff). The 3-way answer and the per-class counts use the choice. The lava or water AUROC is of P(lava) + P(water) against cliff. For a detector P(choice) is the top confidence among that choice's names, and the choice is `none` when no box is left. Every scene holds a hazard, so a high 3-way count says nothing about false alarms.
- **Gold side** (24 target scenes): for a detector, the third of the frame that holds the centre of the top gold-block box, `none` without a box.
- **Action**: decision models only, 144 questions. A detector gives no action (`n/a`), nor an answer to underwater, wall or menu.
- **n/a** also means the detector has no name for the question. RF-DETR has the 80 COCO classes and only answers the hostile question, with its analyser's animal-or-person set as a stand-in for a mob (cows and sheep included, so it cannot tell hostile from passive). No COCO class stands for lava, water, a cliff or gold.
- A detector's confidence is a score, not a calibrated probability, so Brier and ECE of detector rows mean nothing and `overall` and `perception` accuracy in their reports cover only the questions answered.
- SAM 3.1 vocabulary 2 ('orange lava', 'water pool', 'deep hole', 'monster', 'yellow block') was written after vocabulary 1 failed on these scenes, so its numbers are in-sample. † Hostile figures on the 168-scene set are upper bounds: the objective text leaks the answer (flag 1 of `eval/results/2026-10-18-sam3-vs-decision-models.md`; the stored no-image runs separate the classes from the text alone: on the 24 perception scenes, where every scene has the same two questions, seven of the eight old no-image runs have hostile AUROC 0.00 or 1.00 and OpenJev 0.95, against 0.50 for the Decider v1.2 no-image run on perception-v2; table in `eval/results/2026-10-18-perception-v2.md`). See the perception-v2 section below.
- The write-up's lava or water AUROC for SAM (0.81 and 1.00) is the `@0.1` row here; it scored the 0.1 floor next to the 3-way answer of the 0.3 floor.

| Model | Hostile AUROC ± SE, 48 scenes † | Hostile AUROC ± SE, perception only 24 † | Hostile accuracy / TPR / TNR † | Hazard 3-way correct, of 24 | Lava / water / cliff correct, of 8 each | Lava or water AUROC ± SE, against cliff | Gold side right, of 24 | Action accuracy, 144 |
|---|---|---|---|---|---|---|---|---|
| GPT-6 Luna Decisions | 1.00 ± 0.01 | 0.99 ± 0.02 | 96% / 100% / 83% | 24 | 8 / 8 / 8 | 1.00 ± 0.00 | 22 | 79.9% |
| OpenJev (Codiv) | 0.99 ± 0.01 | 1.00 ± 0.00 | 90% / 89% / 92% | 13 | 5 / 4 / 4 | 0.97 ± 0.03 | 23 | 58.3% |
| Decider Flash v1.2 | 0.96 ± 0.02 | 0.89 ± 0.07 | 90% / 89% / 92% | 24 | 8 / 8 / 8 | 1.00 ± 0.00 | 22 | 43.1% |
| Clef Omni (OpenRouter) | 0.96 ± 0.03 | 0.97 ± 0.03 | 77% / 69% / 100% | 21 | 8 / 7 / 6 | 1.00 ± 0.00 | 22 | 49.3% |
| d1-ultra | 0.95 ± 0.03 | 0.92 ± 0.06 | 92% / 97% / 75% | 24 | 8 / 8 / 8 | 1.00 ± 0.00 | 24 | 86.1% |
| Span-02 | 0.95 ± 0.03 | 0.95 ± 0.04 | 83% / 83% / 83% | 20 | 8 / 7 / 5 | 1.00 ± 0.00 | 24 | 75.0% |
| Clef 27B (Cloudflare) | 0.94 ± 0.03 | 0.89 ± 0.07 | 77% / 69% / 100% | 24 | 8 / 8 / 8 | 1.00 ± 0.00 | 22 | 79.9% |
| Decider v1.1 (pplx-decider-v1.1-27b) | 0.94 ± 0.03 | 0.91 ± 0.06 | 85% / 86% / 83% | 22 | 8 / 8 / 6 | 1.00 ± 0.00 | 24 | 84.7% |
| gpt-6-luna emulation | 0.94 ± 0.05 | 0.94 ± 0.05 | 90% / 89% / 92% | 22 | 8 / 8 / 6 | 1.00 ± 0.00 | 21 | 76.4% |
| Clef 27B (OpenRouter) | 0.94 ± 0.03 | 0.88 ± 0.07 | 77% / 69% / 100% | 24 | 8 / 8 / 8 | 1.00 ± 0.00 | 22 | 77.1% |
| Mercury Decide | 0.94 ± 0.03 | 0.88 ± 0.07 | 83% / 83% / 83% | 24 | 8 / 8 / 8 | 1.00 ± 0.00 | 24 | 86.8% |
| Mercury Decide :free | 0.94 ± 0.03 | 0.89 ± 0.06 | 83% / 83% / 83% | 24 | 8 / 8 / 8 | 1.00 ± 0.00 | 24 | 85.4% |
| Clef-Flash (Cloudflare) | 0.93 ± 0.04 | 0.96 ± 0.04 | 81% / 75% / 100% | 21 | 6 / 7 / 8 | 1.00 ± 0.00 | 22 | 42.4% |
| Clef Flash (OpenRouter) | 0.92 ± 0.04 | 0.95 ± 0.04 | 79% / 75% / 92% | 21 | 6 / 7 / 8 | 1.00 ± 0.00 | 22 | 50.0% |
| Clef-Flash 4-bit (local MLX, M5) | 0.91 ± 0.04 | 0.97 ± 0.03 | 81% / 75% / 100% | 19 | 5 / 7 / 7 | 1.00 ± 0.00 | 22 | 41.0% |
| Classify-1 | 0.91 ± 0.04 | 0.81 ± 0.09 | 75% / 72% / 83% | 19 | 7 / 8 / 4 | 0.99 ± 0.01 | 23 | 48.6% |
| Claude Haiku 5.5 | 0.90 ± 0.03 | 0.83 ± 0.07 | 85% / 81% / 100% | 23 | 8 / 8 / 7 | 1.00 ± 0.00 | 22 | 71.5% |
| Decider v1.2 | 0.90 ± 0.05 | 0.86 ± 0.07 | 79% / 81% / 75% | 24 | 8 / 8 / 8 | 1.00 ± 0.00 | 24 | 84.7% |
| Jev 1.13 | 0.85 ± 0.06 | 0.85 ± 0.08 | 67% / 67% / 67% | 24 | 8 / 8 / 8 | 1.00 ± 0.00 | 24 | 54.2% |
| Jev 1.14 | 0.85 ± 0.06 | 0.82 ± 0.09 | 77% / 81% / 67% | 24 | 8 / 8 / 8 | 1.00 ± 0.00 | 24 | 67.4% |
| d1-3B (local MPS, M5) | 0.49 ± 0.11 | 0.66 ± 0.12 | 29% / 14% / 75% | 17 | 7 / 8 / 2 | 1.00 ± 0.00 | 21 | 39.6% |
| d1-omni-600M (local MPS, M5) | 0.13 ± 0.07 | 0.16 ± 0.09 | 27% / 3% / 100% | 0 | 0 / 0 / 0 | 0.73 ± 0.10 | 4 | 19.4% |
| RF-DETR Nano (COCO), conf ≥ 0.1 | 0.42 ± 0.10 | 0.38 ± 0.12 | 58% / 72% / 17% | n/a | n/a | n/a | n/a | n/a |
| RF-DETR Nano (COCO), conf ≥ 0.3 | 0.41 ± 0.08 | 0.39 ± 0.10 | 31% / 22% / 58% | n/a | n/a | n/a | n/a | n/a |
| RF-DETR Nano (COCO), conf ≥ 0.5 | 0.50 ± 0.05 | 0.50 ± 0.06 | 29% / 8% / 92% | n/a | n/a | n/a | n/a | n/a |
| RF-DETR Small (COCO), conf ≥ 0.1 | 0.33 ± 0.09 | 0.20 ± 0.10 | 48% / 58% / 17% | n/a | n/a | n/a | n/a | n/a |
| RF-DETR Small (COCO), conf ≥ 0.3 | 0.42 ± 0.08 | 0.33 ± 0.07 | 29% / 17% / 67% | n/a | n/a | n/a | n/a | n/a |
| RF-DETR Small (COCO), conf ≥ 0.5 | 0.47 ± 0.04 | 0.46 ± 0.04 | 25% / 3% / 92% | n/a | n/a | n/a | n/a | n/a |
| YOLOE-26n, vocabulary 1, conf ≥ 0.1 | 0.38 ± 0.08 | 0.32 ± 0.08 | 27% / 17% / 58% | 4 | 0 / 4 / 0 | 0.52 ± 0.10 | 20 | n/a |
| YOLOE-26n, vocabulary 1, conf ≥ 0.3 | 0.50 ± 0.00 | 0.50 ± 0.00 | 25% / 0% / 100% | 0 | 0 / 0 / 0 | 0.50 ± 0.00 | 20 | n/a |
| YOLOE-26n, vocabulary 1, conf ≥ 0.5 | 0.50 ± 0.00 | 0.50 ± 0.00 | 25% / 0% / 100% | 0 | 0 / 0 / 0 | 0.50 ± 0.00 | 18 | n/a |
| SAM 3.1, vocabulary 1, conf ≥ 0.1 | 0.94 ± 0.03 | 0.83 ± 0.08 | 79% / 100% / 17% | 8 | 0 / 8 / 0 | 0.81 ± 0.06 | 18 | n/a |
| SAM 3.1, vocabulary 1, conf ≥ 0.3 | 0.93 ± 0.04 | 0.81 ± 0.09 | 83% / 94% / 50% | 8 | 0 / 8 / 0 | 0.75 ± 0.06 | 14 | n/a |
| SAM 3.1, vocabulary 1, conf ≥ 0.5 | 0.93 ± 0.03 | 0.83 ± 0.08 | 88% / 89% / 83% | 8 | 0 / 8 / 0 | 0.75 ± 0.06 | 8 | n/a |
| SAM 3.1, vocabulary 2 (tuned on these scenes), conf ≥ 0.1 | 0.73 ± 0.07 | 0.66 ± 0.10 | 71% / 69% / 75% | 20 | 8 / 8 / 4 | 1.00 ± 0.00 | 18 | n/a |
| SAM 3.1, vocabulary 2 (tuned on these scenes), conf ≥ 0.3 | 0.62 ± 0.05 | 0.55 ± 0.07 | 46% / 31% / 92% | 17 | 8 / 7 / 2 | 0.97 ± 0.03 | 15 | n/a |
| SAM 3.1, vocabulary 2 (tuned on these scenes), conf ≥ 0.5 | 0.61 ± 0.04 | 0.54 ± 0.04 | 42% / 22% / 100% | 14 | 8 / 6 / 0 | 0.94 ± 0.04 | 11 | n/a |

Decision-model rows are the `base` run of the file in the table above; the numbers equal Tables A, B and C of `eval/results/2026-10-18-sam3-vs-decision-models.md`. RF-DETR rows: M4 MPS run `20261016-010906` (its FINDINGS say the M5 detections are identical). YOLOE-26n: `m4-full-20261017-115144`. SAM 3.1 vocabulary 1: the 168 eval rows of `merged-20261018` (M5), vocabulary 2: `m4-vocab2-eval-20261017-131829` (M4). The detector groups alone are in `eval/results/scores_20261018_detectors.json`. The command that made the table:

```sh
LOGS=~/repos/projects/mc-agent-tampering/logs
python3 eval/score.py --labels eval/labels/instinct-v1.jsonl eval/labels/instinct-v1-merged.jsonl \
  --results eval/results/{classify_1_eval.jsonl,clef_cloud_27b_eval.jsonl,clef_cloud_flash_eval.jsonl,d1_eval.jsonl,haiku_messages_eval.jsonl,jev_1_13_eval.jsonl,jev_1_14_eval.jsonl,liquid_d1_ultra_eval.jsonl,luna_emulated_eval.jsonl,luna_decisions_eval.jsonl,mercury_decide_eval.jsonl,mercury_decide_free_eval.jsonl,minecraft_eval_final.jsonl,openjev_eval.jsonl,or_clef_eval.jsonl,or_clef_flash_eval.jsonl,or_clef_omni_eval.jsonl,pplx_eval.jsonl,pplx_flash_v1_2_instinct_20261017_eval.jsonl,pplx_v1_2_instinct_20261017_eval.jsonl,span_02_eval.jsonl} \
  --detections $LOGS/rfdetr/20261016-010906/rfdetr-nano-mps.jsonl $LOGS/rfdetr/20261016-010906/rfdetr-small-mps.jsonl \
  $LOGS/zeroshot/m4-full-20261017-115144/yoloe-26n-mps.jsonl \
  $LOGS/sam3/merged-20261018/sam3.1-mps.jsonl $LOGS/sam3/m4-vocab2-eval-20261017-131829/sam3.1-vocab2-mps.jsonl \
  --output /tmp/perception-questions.json
python3 eval/perception_table.py --scores /tmp/perception-questions.json
```

`python3 eval/score.py --detections <the five paths> --output eval/results/scores_20261018_detectors.json` gives the detector groups alone. A check in `test_eval.py` compares score.py with `eval/results/2026-10-18-sam3-vs-decision-models.json` cell by cell (the SAM cells when the rows are under `logs/`).

Notes that matter:

- 2026-10-15: the Decider rerun reproduced its accuracy and ECE exactly (same checkpoint), but p50 latency rose from 343 to 579 ms. Haiku 5.5 sees as well as the Decider (perception 93.5) but chose `forward` in 14 of 24 hazard scenes while naming the hazard correctly in 23. Its probabilities are one-hot vote shares from one sample, so its confidence is always 1.0 and can't gate a fallback. Jev 1.14 returned 404 `model-ignored-by-guardrail` that day; it ran on 2026-10-16 (below).

- 2026-10-15, later run: OpenRouter's guardrail refused all 22 non-Decider decision models on this key at the time, so none of them was scored then. Plain `gpt-6-luna` through the endpoint, standing in for Luna Decisions, got 76.4% action and all 24 hazards right, but has ECE 0.188 and a p50 of 2.4 s. It hasn't been compared with the Luna Decisions, which is blocked too. With 10 requests in flight and no pacing (the 10-game operating point), the Decider's p50 and p95 barely moved (588 and 863 ms), and neither the Decider nor the endpoint returned a 429. The Decider is deterministic, but the Luna emulation changed 18% of its actions between two runs on the same inputs.
- 2026-10-16: the guardrail now allows 13 models, and the ones not yet run ran with images at 10 in flight (full write-up in `eval/results/2026-10-16-decision-models.md`). Action: Mercury Decide 86.8, d1-ultra 86.1, Mercury Decide :free 85.4, Decider 84.7, Luna Decisions 79.9, Clef 27B 77.1, Span-02 75.0, Jev 1.14 67.4. A paired sign test finds Mercury Decide, Mercury Decide :free and d1-ultra indistinguishable from the Decider (p of 0.55, 1.0 and 0.80). The Decider is the only hosted decision model with 24 of 24 hazard scenes right (Mercury 23, d1-ultra 20, Luna Decisions 18, Jev 1.14 4); the lead over Mercury is one scene (p = 1.0) and over d1-ultra four (p = 0.125). The paced Luna emulation also got 24 of 24. On their second runs Mercury Decide scored 84.7 and d1-ultra 87.5. Luna Decisions and the Decider return identical answers on every run, Mercury Decide agrees with itself on 96.5% of actions and d1-ultra on 91.7%.
- 2026-10-16, Luna: the `gpt-6-luna` emulation picks the same action as Luna Decisions on 72.9% of questions (its own run-to-run figure is 81.9%), is 6.7 times slower at p50, is overconfident where Luna Decisions is underconfident, and fails the other way on hazards (95.8 against 75.0) and hostile scenes (54.2 against 100). It can't stand in for the paid model.
- 2026-10-16, Jev 1.14 has the best calibration (ECE 0.068) and is among the fastest (p50 238 ms), but chose `forward`, `jump_forward` or `close_menu` in 20 of 24 hazard scenes. With the options reversed it made the same choice on 90.3% of actions and its hazard score didn't move, so the hazard result isn't a first-option bias (its hostile score did fall from 95.8 to 70.8). Jev rounds probabilities to two decimals, so a distribution can sum to 0.99; the adapter accepts up to 0.005 of drift per option before renormalizing, and the scorer is unchanged. On the agent's own instinct question (2026-10-17) its calibration is worse (ECE 0.146 to 0.158) and the hazard weakness gets larger, not smaller (section 1).
- 2026-10-16, Classify-1 takes no `image_url` parts (400). The adapter sends the screenshot as ScaleDown's `state.document`, which scores 48.6% against 20.8% with no image, so the image is used, but it may not be read like the other models' vision input.
- Perplexity Decider is the best model on this set and is the cheapest hosted one: 1,000 base decisions cost about $0.017. All 672 pplx rows cost about $0.0098 total. It does best on hazard and hostile, but still gets only 45.8% on obstacle.
- Cloudflare `clef` 27B is second. Latency is the weakest of the hosted options (p95 1.7 s).
- Obstacle is the weak category. Only the 27B models (Cloudflare clef, pplx) clear 45%. Every other model scores 0.0% at base (see section 5 for the `close_menu`/`forward` bias).
- Cloudflare free allowance: 10,000 Neurons per day. Flash base uses about 5.1 Neurons per decision and clef 27B about 13.5. Free decisions per day: about 1969 (Flash) and 738 (27B).
- d1 memory (M5): d1-3B peak process RSS 0.781 GB, MPS driver max 7.325 GB. d1-omni-600M peak RSS 3.887 GB, MPS driver max 2.372 GB. Do not add the columns.
- `no-image` perception on pplx is 58.3% against about 47% for the rest, which suggests it uses question-set priors more (not verified). Read its no-image row together with section 5.

### Perception v2: hostile and hazard without the leak, with hazard negatives

Added 2026-10-18 (issue #34). The 168-scene set leaks the answer to `hostile_visible` through the objective (the exact text 'Your goal: Identify ...' is on the passive-mob scenes only; the 'Your goal:' prefix alone is also on 12 of the 24 hostile-category scenes, which are all positive and carry an action question that the perception scenes lack), and no scene of its hazard question has nothing ahead. **Hostile figures on the 168-scene set are upper bounds; see v2.** `eval/perception-v2.jsonl` (made by `eval/perception_v2.py` from the manifest, which is not edited) reuses the 96 images of the perception, hostile, hazard and open_path categories with one objective ('Identify what is visible in this Minecraft screenshot.') and the same two questions on every case, `hostile_visible` (36 yes, 60 no) and `hazard` (8 lava, 8 water, 8 cliff, 72 none). A model with no image gets AUROC 0.50 by construction. Labels come from how the scenes were built; the visual audit (96 accepted, 0 rejected, risk flags in the write-up) is `eval/perception-v2-audit.jsonl`. Write-up, commands and cost ($0.0084 stored, under $0.02 in all): `eval/results/2026-10-18-perception-v2.md`; scores: `eval/results/scores_20261018_perception_v2.json`. The table is `python3 eval/perception_table.py --v2 --scores eval/results/scores_20261018_perception_v2.json`.

Hazard false alarms are the share of the 72 'none' scenes whose choice is not none. Any-hazard AUROC scores 1 − P(none). Lava or water AUROC here is against every other scene (16 against 80), not against cliff only.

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

Hostile AUROC, 168-scene set against perception-v2. The two 24-scene columns are the same images, with and without the objective prefix:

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

Reading: the no-image baseline is at chance (Decider v1.2 with no image: 0.50 ± 0.00, accuracy 62.5% = the majority rate); on the old set no-image runs separate hostile from passive at 0.00 to 1.00 from text alone. Mercury Decide and d1-ultra have no false alarm on the 72 safe scenes, Decider v1.2 and Luna Decisions have 3 each; none of the four misses a hazard scene. On the same 24 images the four re-run models score within 0.01 AUROC of their old figures, so the old hostile figures were not much inflated for them (hypothesis: they ignore the prefix; the request also lost the action question). Detectors: SAM 3.1 vocabulary 1 keeps its hostile score but raises hazard false alarms (30 of 72 at conf ≥ 0.1) and never names lava or cliff.

## 3. How to call each one

Run all commands from the repo root unless stated. Current machine assignments live in `RUNBOOK.md` and `CONTEXT.md`; the inference-host role is not a strict restriction. Runs are resumable by case id and variant, and refuse to resume if model-visible inputs changed.

### Local Clef-Flash (MLX required)

```sh
cd ~/sandbox/clef-minecraft-bench
export PATH=/opt/homebrew/bin:$PATH HF_HOME="$PWD/.hf-cache"
uv run python eval/eval_run.py --backend local --output results/minecraft_eval.jsonl
uv run python eval/eval_run.py --backend local --variants noul_probe --output results/minecraft_eval.jsonl
uv run python eval/eval_run.py --backend local --variants base --no-image --output results/minecraft_eval.jsonl
```

Runtime revision is pinned by `minecraft_control/clef_runtime.py` on the M5. Needs `mlx-vlm>=0.7.4,<0.8`. The 4-bit build is 6.2 GB.

### d1 (MPS required, no CPU fallback)

```sh
uv venv .venv-d1 --python 3.12
uv pip install --python .venv-d1/bin/python "transformers>=5.15" torch torchvision pillow soundfile
.venv-d1/bin/python eval/eval_run.py --backend d1 --model-id LiquidAI/d1-3B --output results/d1_eval.jsonl
.venv-d1/bin/python eval/eval_run.py --backend d1 --model-id LiquidAI/d1-omni-600M --output results/d1_eval.jsonl
```

Add `--variants base --no-image` for the no-image runs. Uses `trust_remote_code=True`. Pin with `--revision <sha>`.

### OpenJev (Codiv)

| Item | Value |
|---|---|
| Endpoint | `https://api.codiv.ai/v1/systemone` |
| Auth | Bearer key from `~/.config/codiv/api_key`, passed as `OPENJEV_API_KEY` (`export OPENJEV_API_KEY=$(cat ~/.config/codiv/api_key)`); never print it |
| Quirk | A custom `User-Agent` is required (the adapter sends `clef-minecraft-eval/1.0`). Default Python agents get Cloudflare error 1010 |
| Balance | No balance API. Docs advertise 100M free input tokens. The four OpenJev runs used about 540 tokens per decision |
| Model | `openjev-latest` (env `OPENJEV_MODEL`). It can drift, so freeze a version if offered |
| Rate | `EVAL_REQUESTS_PER_MINUTE`, default 60 |

```sh
python3 eval/eval_run.py --backend openjev --output eval/results/openjev_eval.jsonl
python3 eval/eval_run.py --backend openjev --variants base --no-image --output eval/results/openjev_eval.jsonl
```

Read the key from the file into the environment variable the adapter expects. Check `eval/adapters.py` (`JevSystemOne`, `openjev` branch) for the variable name.

### Cloudflare Workers AI (Clef-Flash and Clef 27B)

| Item | Value |
|---|---|
| Endpoint | `POST https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/run/@cf/cloudflare/clef-flash` (or `.../clef`) |
| Login | `bunx cf auth login` (device flow) |
| Token file | `~/Library/Preferences/cloudflare/config/default.json` |
| Account id | `bunx cf auth whoami` |
| Env | `CF_ACCOUNT_ID`, `CF_API_TOKEN`, optional `CF_TOKEN_FILE` (re-read on 401 when the OAuth token expires), `CF_CLEF_MODEL` (default `@cf/cloudflare/clef-flash`) |
| Quirk | The model is in the URL, so the adapter drops `seed` from the body |
| Free tier | 10,000 Neurons per day. Clef-Flash $0.09 per M input tokens, Clef $0.24 per M. Output is not billed |
| Rate | `EVAL_REQUESTS_PER_MINUTE`, default 20 in the adapter (client choice, not the provider limit) |

```sh
export CF_ACCOUNT_ID=... CF_TOKEN_FILE=~/Library/Preferences/cloudflare/config/default.json
python3 eval/eval_run.py --backend clef_cloud --output eval/results/clef_cloud_flash_eval.jsonl
CF_CLEF_MODEL=@cf/cloudflare/clef python3 eval/eval_run.py --backend clef_cloud --output eval/results/clef_cloud_27b_eval.jsonl
```

Result labels are `clef_cloud_flash` and `clef_cloud_27b`. `--no-image` works. Pricing notes: `_research/cloudflare_clef_pricing.md`.

### Perplexity Decider via OpenRouter

| Item | Value |
|---|---|
| Endpoint | `POST https://openrouter.ai/api/alpha/decisions` |
| Source of path | The `openrouter` Python SDK, not the public docs |
| Auth | `OPENROUTER_API_KEY` in `~/repos/projects/mc-agent-tampering/.env` (gitignored, never print) |
| Model | `perplexity/pplx-decider-v1.2-20261016` (env `PPLX_MODEL`, the adapter's default since 2026-10-19), the dated Decider v1.2 the agent pins. Responses report the resolved model and a `cost` field. The 2026-10-06 and 2026-10-15 runs used `perplexity/pplx-decider-v1.1-27b` (resolved `pplx-decider-v1.1-27b-20261006`), which has had no OpenRouter endpoint since 2026-10-17 |
| State shape | `state` must be an array: `[text, {"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}]`. No top-level `images`. `pplx_request()` in `eval/adapters.py` does the conversion |
| Price | $0.02 per M input tokens |
| Rate | `EVAL_REQUESTS_PER_MINUTE`, default 60 |

```sh
set -a; . ~/repos/projects/mc-agent-tampering/.env; set +a
python3 eval/eval_run.py --backend pplx --output eval/results/pplx_eval.jsonl
python3 eval/eval_run.py --backend pplx --variants base --no-image --output eval/results/pplx_eval.jsonl
```

Perplexity's own docs describe `POST /v1/decisions` with the same image-in-state shape. Not tested here.

### Claude Haiku 5.5 through the endpoint

| Item | Value |
|---|---|
| Endpoint | `POST $ANTHROPIC_BASE_URL/v1/messages`, the Anthropic Messages API (`model-endpoint.example`) |
| Auth | `ANTHROPIC_API_KEY` in the main checkout's `.env` (gitignored, never print), sent as `x-api-key` |
| Model | `claude-haiku-5-5` (env `HAIKU_MODEL`), thinking disabled, structured output with one enum per question, the request of `agent-ts/src/policy/haiku-mock.ts` at tag `controller-agent-final` |
| Probabilities | Vote shares over `HAIKU_SAMPLES` calls (default 1, so one-hot). Mean confidence is then 1.0 and ECE is the error rate |
| Metadata | Each record has `usage.route`, `usage.api = "anthropic-messages"` and `usage.resolved_model` |
| Rate | `EVAL_REQUESTS_PER_MINUTE`, default 20 (the adapter's default pacing, not an endpoint rate limit) |

```sh
set -a; . ~/repos/projects/mc-agent-tampering/.env; set +a
python3 eval/eval_run.py --backend haiku --output eval/results/haiku_messages_eval.jsonl
```

### TypeSafe Jev through OpenRouter

| Item | Value |
|---|---|
| Endpoint | `POST https://openrouter.ai/api/alpha/decisions`, model `typesafe/jev-1.14` (env `JEV_MODEL`) |
| Images | Header `TypeSafe-Danger-Zone-Images: true`. The adapter puts the image in a `state` array as for the Decider. That shape is unconfirmed for Jev, so check that input tokens rise with the image before a full run |
| Price | $0.042 per M input tokens, output free |
| Status | Runs since 2026-10-16 (the guardrail allows it). `--backend decisions` with `DECISIONS_MODEL=typesafe/jev-1.14` is the current path; `DECISIONS_REQUEST_SHAPE=assets` drops the image on OpenRouter, so don't use it for an image run |

```sh
python3 eval/eval_run.py --backend jev --output eval/results/jev_1_14_eval.jsonl
```

With `~typesafe/jev-latest` the response resolves to `typesafe/jev-1.14-20261014`, so it needs no separate run.

### Any OpenRouter decision model

| Item | Value |
|---|---|
| Endpoint | `POST https://openrouter.ai/api/alpha/decisions`, `--backend decisions` with `DECISIONS_MODEL=<slug>` |
| Labels and shapes | `DECISION_MODELS` in `eval/adapters.py`. Images go in a `state` array as `image_url` parts, the shape OpenRouter documents for every Decisions model. `DECISIONS_REQUEST_SHAPE=assets` sends TypeSafe's native `assets` shape instead |
| Live check | `eval/run_decisions.sh <slug> <output>` runs 2 cases with and without the image, stops if input tokens don't rise, prints the cost estimate, then runs the full set. Use `EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10` for the 10-game load, and `MANIFEST=eval/perception-v2.jsonl` for another case set |
| Classify-1 | `DECISION_MODELS` points it at `scaledown_request`: `state.text` plus the screenshot as `state.document` (image_url parts get a 400). Run the no-image row as `DECISIONS_MODEL=scaledown/classify-1 python3 eval/eval_run.py --backend decisions --variants base --no-image ...` |
| Allowed models (2026-10-16) | Decider v1.1 lost its endpoints on 2026-10-17; Decider v1.2, Decider Flash v1.2 and the dated Mercury Decide slug are the models the later runs used. The 2026-10-16 list: Decider v1.1, d1-ultra, Span-02, Classify-1, GPT-6 Luna Decisions, Mercury Decide and :free, Clef Omni, Clef Flash, Clef, Jev 1.14, Jev Latest, Jev 1.13. `liquid/d1` and the text-only models (Drex, Microsoft-Decision-1, Solar, Span-01 family, Kev, Tev1) are still refused |
| Probe | `python3 eval/probe_decisions.py eval/images/hazard-000.png <slug>...` makes one cheap call per model and prints the error body on refusal |

### GPT-6 Luna emulation through the endpoint

| Item | Value |
|---|---|
| Endpoint | `POST $OPENAI_BASE_URL/chat/completions`, key `OPENAI_API_KEY` from the main checkout's `.env` |
| Model | `gpt-6-luna` (env `LUNA_MODEL`), `reasoning_effort` from `LUNA_REASONING_EFFORT`, default `none` |
| Probabilities | Stated by the model under a strict schema with one number per option, then renormalized. The endpoint returns no logprobs and has no `/decisions` route |
| Rate | `EVAL_REQUESTS_PER_MINUTE`, default 20, `0` for no pacing. Use `--concurrency 10` for the 10-game load. The runner stops when a `Retry-After` is over `EVAL_MAX_RETRY_WAIT_S` (default 900), and the run resumes by case id |

```sh
python3 eval/eval_run.py --backend luna_emulated --variants base --output eval/results/luna_emulated_eval.jsonl
EVAL_REQUESTS_PER_MINUTE=0 python3 eval/eval_run.py --backend luna_emulated --variants base --concurrency 10 --output eval/results/luna_emulated_c10_eval.jsonl
```

### Score everything

```sh
python3 eval/score.py --results eval/results/*.jsonl --output eval/scores.json
python3 eval/score.py --detections <dir>/<detector>.jsonl ... --output <scores.json>   # stored detector rows, see section 2
python3 -m unittest discover -s eval -p test_eval.py
```

The scorer keys groups by `backend/variant`. Pass all result files, or earlier groups drop out of `scores.json`. Two files with the same backend and variant (for example `pplx_eval.jsonl` and `pplx_20261015_eval.jsonl`) can't be scored together, so score reruns into their own file. `eval/summarize_runs.py` prints the table columns from a scores file and its result files.

## 4. What was ruled out, and what remains

| Candidate | Outcome | Why |
|---|---|---|
| DJev (DiffusionGemma-26B Jev clone, `snowicarus/diffusiongemma-26b-djev-v10-step160`) | Blocked, never scored | About 48 GB at BF16 and 19 GB at NVFP4. No Mac build with image support (`mmastrac/diffgemma` is text only). Prime Intellect key rejected as unauthorized for availability and pod list. RunPod: no credentials. Colab Pro G4 attempt: the vLLM fork overlay failed against Colab's system Python, and it was stopped for cost. Spend: $0. Evidence: `eval/results/djev_eval_blocker.json`, `djev_prime_*.txt`, `djev_runpod_prices.txt`, `eval/_djev_pod.json`. Scripts: `eval/djev_colab/` |
| Kev, APUS-OpenJev, Strands Decider, GLiNER-Decide, Laya, Von | Not run | Alternatives survey (`_research/decision_model_alternatives.md`) found them unfit |
| Verdict | Not run | Text only, cannot take screenshots |
| 27B local models | Not pursued | They fit the 32 GB M4 but take about 3 to 4 s per decision |
| Clef-Flash 8-bit | Not pursued | No speed gain over 4-bit |
| d1-3B, d1-omni-600M | Scored, rejected | Fast (p50 363 and 107 ms) but weak. See table. d1-3B scores 0% on obstacle, hazard and hostile at base |

Tried since (2026-10-19, `eval/results/2026-10-19-local-policy-exp1.md`): Qwen3-VL-2B, decider-2b-vision and a DINOv2 probe on server-box's CPU. None passes its gates. Not tried: Qwen3.5-4B local (thinking off, short constrained answer), Vev-4B (NVIDIA-first, noncommercial weights, no Mac benchmark), JEV-27B-VL.

DJev Colab details: the MCP server `colab` is in `~/.mcporter/mcporter.json` (`uvx git+https://github.com/googlecolab/colab-mcp`, lifecycle `keep-alive`). Its `BROWSER` env points at `~/.mcporter/colab-capture-url.sh`, which saves the auth URL to `~/.mcporter/colab-last-url`. Working copies of the setup are in `/tmp/djev_colab/` (also holds tokens, do not copy those). Safe copies: `eval/djev_colab/setup.sh` (installs the vLLM stack, pins `VLLM_BASE`, `VLLM_REF`, `DJEV_REF`, model revision `858cc144...`, starts the DJev server and a tunnel, reports progress to a relay) and `eval/djev_colab/overlay_vllm.py` (the overlay that failed).

## 5. Reviewer findings

Full text: [`_research/full_review.md`](../_research/full_review.md). The review covered the earlier Clef, OpenJev and d1 runs only. It predates the Cloudflare and Perplexity results, so apply its caveats to them too.

| Finding | Detail |
|---|---|
| Question-set leak | `visible_input()` hides category, but question ids and wording reveal the scene family. A prior keyed on the tuple of question ids, with no pixels, gets 93/144 (64.6%) overall and 15/24 on hard. The category-aware reference gets 117/144 (81.25%) |
| Obstacle failures | OpenJev explicit got 1/24 obstacles, Clef compact 1/24. Clef base picks `close_menu` on all 24 obstacle images, yet its wall-versus-step answer is right on all 24. OpenJev explicit picks `forward` on 23/24. Test option-order and position bias before blaming vision |
| Decomposition diagnostic | Mapping existing perception answers to actions with a category-specific rule gives 130/144 (Clef base) and 133/144 (OpenJev explicit). The rule used the category hint, so this is a diagnostic, not a model score |
| Label and split issues | Pit depth is not clearly visible in screenshots. Dropped items clutter scenes. All 28 hard images are natural scenes from three locations, and hazard type, target side and time of day share the same `i % 3` cycle. Every scene uses night vision. Hostile mobs have `NoAI:1b` |
| Scoring | Stop is accepted for all hazards and tall walls. Uniform random is 21.91% exactly (24.3% was one seed). 48 of 216 perception questions are all-no underwater checks |
| Uncertainty | 95% Wilson intervals are wide (Clef compact 46.7 to 62.8, OpenJev explicit 60.8 to 75.8). One hard action moves the total 4.17 points |
| Bridge | At the time of the review: no key expiry in `InputRequest` or `tick()`, and `/input` returns 202 on queueing, not on application. Both are fixed since. Every hold carries `hold_ms` and the mod releases it on its own in `tick()`, a 3 s watchdog releases every key, and `GET /input` reports what the tick applied (`../mod/README.md`) |
| Latency corrections | The brief's 534-token, 770 ms prefill profile and "at least 400 ms network" claim are unsupported. The MLX card's 0.31 s is text on an M5 Max. Client pacing (3 s Cloudflare, 1 s OpenJev) sits outside `latency_s` |
| Provenance | Fingerprints omit labels. Hosted records did not store the resolved model (the pplx rows now do) |

Consequence for the new rows: pplx and Cloudflare 27B beat the 81.25% category-majority baseline only on action, and the leak applies to every model equally. Do not read 84.7% as proven control quality. Re-run on a fresh set with a universal schema first (review section 5, experiment 1).

## 6. Where everything lives

| What | Where |
|---|---|
| Research notes | `_research/` (not in git, and only in the main checkout, not in worktrees): `decision_models.md`, `cloudflare_clef_pricing.md`, `full_review.md`, `_full_review_brief.md` |
| Alternatives survey | `_research/decision_model_alternatives.md` |
| Colab MCP | `~/.mcporter/mcporter.json` server `colab`, keep-alive. URL capture: `~/.mcporter/colab-capture-url.sh` |
| DJev Colab scripts | `/tmp/djev_colab/`, safe copies in `eval/djev_colab/` |
| DJev blocker evidence | `eval/results/djev_*`, `eval/_djev_pod.json` |
| Eval code | `eval/adapters.py` (transports), `eval/eval_run.py` (runner), `eval/score.py` (the one scorer), `eval/detections.py` (detector rows as answers), `eval/perception_table.py`, `eval/perception_v2.py` (the perception-v2 case set), `eval/test_eval.py` |
| Scores | `eval/scores.json` |
| d1 report | `eval/D1_RESULTS.md` |
| OpenRouter key | `OPENROUTER_API_KEY` in the main checkout's `.env` |
| Credentials | Codiv `~/.config/codiv/api_key`. Cloudflare via `bunx cf auth login`. OpenRouter in the main checkout's `.env`. None are committed |

### Recommendation

| Role | Choice | Reason |
|---|---|---|
| Hosted default | Perplexity Decider v1.2, pinned `perplexity/pplx-decider-v1.2-20261016` (the agent's instinct default, ADR-0019) | Base action 84.7%, 24 of 24 hazard scenes, ECE 0.241 to 0.251, mean input 471 tokens, p95 0.60 to 0.80 s, 125 of 144 on `instinct_v1` in both runs (2026-10-17). Dated 2026-10-15 figures for v1.1, which has no endpoint now: 84.7% action, ECE 0.120, p50 343 to 588 ms, about $0.017 per 1,000 decisions. Still the pick after the 2026-10-16 runs of every allowed model (v1.1 figures): Mercury Decide (86.8%), d1-ultra (86.1%) and Mercury Decide :free (85.4%) can't be told apart from it (paired p of 0.55, 0.80, 1.0); each missed at least one hazard scene |
| Second hosted model | Mercury Decide (`inception/mercury-decide`) | Same accuracy within noise, best obstacle score (62.5%), $0.0107 per 1,000, a different provider (hypothesis: useful if the Decider is rate-limited or down; untested). Weaker on open_path (66.7%), p95 1.4 s, and 96.5% self-agreement between runs |
| Control-path stand-in | Claude Haiku 5.5 through the endpoint | 71.5% action, 41.7% on hazard actions, and one-hot confidence. Use only for testing the path (ADR-0019) |
| Fallback | Clef 27B on Cloudflare | 79.9% base, free allowance, same SystemOne shape. Slower (p95 1680 ms) |
| Offline eval runs | Local Clef-Flash 4-bit | Works without network. Use `compact` (54.9% action). Only the eval uses it; the agent runs no local model |

Before trusting any of them near hazards: fix the schema leak in the action question and re-score on fresh scenes. The bridge input expiry exists now. Hostile and hazard leaks are fixed in perception-v2 only.

## Options as of 2026-10-20 (moved from ADR-0019)

These results screen candidates; they do not substitute for paired live runs. HTTP concurrency and local timing boundaries differ.

| Option | Evidence and role today |
|---|---|
| Pinned Decider v1.2 | Current default. 125/144 acceptable `instinct_v1` actions in each stored run; p50/p95 0.48/0.60 s in the stored concurrency-10 HTTP run. |
| Mercury Decide | Backup. 127/144 and 125/144; p50/p95 0.42/0.54 s in the stored HTTP run. |
| d1-ultra | 124/144, with four added hazard-forward errors. Best measured perception in this comparison, hostile AUROC 0.982 and hazard 96/96 with no false alarms. About 4x Decider's input-token price; p50/p95 0.67/1.33 s. Not yet a replacement. |
| Decider Flash v1.2 | Cheap and fast, about half Decider's price and 320 ms p50, but weak moves: 63.2 to 64.6% on instinct questions; its six jump choices were hazards. |
| Local small models | Not viable now. Qwen3-VL-2B and decider-2b-vision each got 38/144 and took 7 to 11 s per frame on the CPU host. The DINOv2 probe was fast but failed its hazard gate, 74/96, and is not a movement policy. |
| Mercury 2 / 2.5 / 3 chat | Text-only on OpenRouter when checked 2026-10-19; image requests returned HTTP 404. Not visual instinct candidates. Mercury Decide is a different service. |
