# Decision models on the screenshot eval, with the guardrail open (2026-10-16)

The Perplexity Decider v1.1 stays the pick for the movement controller. Nothing beats it on this set with support from the data. Three models are 1 to 3 questions (0.7 to 2.1 points) from it on action and can't be told apart from it: Mercury Decide (86.8%), d1-ultra (86.1%) and Mercury Decide :free (85.4%), against the Decider's 84.7%. The Decider is the only hosted decision model that got all 24 hazard scenes right (the paced Luna emulation did too, then missed one at 10 in flight), and it is the only one of the four that returns the same answer on every run. The hazard lead is small: it is 1 scene over Mercury Decide and 4 over d1-ultra, and the sign test on those hazard scenes gives p of 1.0 and 0.125.

The Luna emulation (`gpt-6-luna` through the endpoint) can't replace GPT-6 Luna Decisions. It picked a different action on 27% of questions, and it is about 6.7 times slower at the median. The paid model isn't the pick either: it scored 79.9% on action and walked into 6 of 24 hazards.

Same 168 cases (144 action and 216 perception questions), one 640x360 PNG each, base variant, images on, 10 requests in flight, no per-minute pacing, scored with `eval/score.py` unchanged. No 429 came back from any provider. Earlier results are in `2026-10-15-decision-models.md` and `2026-10-15-jev-decider-haiku.md`.

## What the guardrail allows now

The user's allowlist has 13 models. I probed every model I hadn't run once (text, then text with one screenshot) at about 23:2x EDT on 2026-10-15, which is 2026-10-16 UTC (the file names use the UTC date; the root's 23:3x probe is the same evening). Output is `decisions_probe_20261016b.jsonl`. The earlier 22:xx probe is `decisions_probe_20261016.jsonl`.

| Result | Models |
|---|---|
| Ran with images | GPT-6 Luna Decisions, Mercury Decide, Mercury Decide :free, d1-ultra, Span-02 (plus Jev 1.14, Jev 1.13, the three Clefs and the Decider, which ran earlier) |
| Allowed, text only | Classify-1. It answers 400 to `image_url` parts ("ScaleDown does not accept image_url parts in state"). I sent the screenshot as ScaleDown's `state.document` instead (see below) and ran a no-image row too |
| Not run: same model as another row | `~typesafe/jev-latest` resolves to `typesafe/jev-1.14-20261014`, which already ran |
| Refused, 404 `model-ignored-by-guardrail`, not run | `liquid/d1`, Drex v2.0 and v1.5, Microsoft-Decision-1, Solar Decide and Solar Decide Flash, Span-01, Span-01 Lite and its :free variant, Kev 4B, Tev1 4B |

Span-02 answered 200 on the first call, with no 429.

**Classify-1 request shape.** ScaleDown reads only `state.text` and one base64 `state.document` with `document_mime_type` (docs.scaledown.ai/api-reference/decisions.md). A plain string or a `{"text": ...}` object gave the same answer. Adding the PNG as `document` raised input tokens from 793 to 1237 and changed the answer, so the image reaches the model. How ScaleDown reads a document isn't documented in what I found. It may not be the same as the vision input of the other models, so treat the Classify-1 image row as a different input path (`scaledown_request` in `eval/adapters.py`).

## Results

Action is acceptable-set top-1 over 144 questions. Perception covers 216 questions. Category columns are base action accuracy over 24 questions each. Latency is per request in ms (nearest rank, 168 decisions). ECE uses 10 bins on action questions, with the top probability as confidence. USD is per 1,000 decisions at the cost OpenRouter reported (the Luna emulation row is list price). Files are in `eval/results/`; scores are in `scores_20261016_new_models.json` (new rows), `scores_20261016_openrouter_c10.json` and `scores_20261016_jev_diagnostics.json` (the 22:xx runs).

| Model (base, images, 10 in flight) | Action | Perception | Obstacle / hazard / hostile | ECE / mean conf. | Latency p50 / p95 / p99 | Input tokens | USD per 1,000 |
|---|---|---|---|---|---|---|---|
| **Perplexity Decider v1.1** (`pplx_c10_eval.jsonl`) | 84.7 | 92.6 | 45.8 / 100.0 / 95.8 | 0.120 / 0.729 | 588 / 863 / 4661 | 845 | 0.0169 |
| **Mercury Decide** (`mercury_decide_eval.jsonl`) | 86.8 | 93.5 | 62.5 / 95.8 / 95.8 | 0.107 / 0.881 | 525 / 1415 / 2027 | 536 | 0.0107 |
| Mercury Decide :free (`mercury_decide_free_eval.jsonl`) | 85.4 | 93.5 | 58.3 / 95.8 / 95.8 | 0.105 / 0.874 | 480 / 1418 / 1748 | 536 | 0 |
| d1-ultra (`liquid_d1_ultra_eval.jsonl`) | 86.1 | 96.3 | 37.5 / 83.3 / 95.8 | 0.203 / 0.658 | 287 / 599 / 923 | 1007 | 0.0423 |
| GPT-6 Luna Decisions (`luna_decisions_eval.jsonl`) | 79.9 | 96.3 | 45.8 / 75.0 / 100.0 | 0.237 / 0.650 | 320 / 479 / 512 | 605 | 0.0605 |
| Clef 27B (`or_clef_eval.jsonl`) | 77.1 | 92.1 | 45.8 / 79.2 / 58.3 | 0.119 / 0.651 | 685 / 1471 / 1755 | 620 | 0.149 |
| Span-02 (`span_02_eval.jsonl`) | 75.0 | 93.5 | 37.5 / 41.7 / 83.3 | 0.078 / 0.753 | 729 / 2088 / 2306 | 947 | 0.0095 |
| `gpt-6-luna` emulation via the endpoint (`luna_emulated_c10_eval.jsonl`) | 74.3 | 94.4 | 50.0 / 95.8 / 54.2 | 0.162 / 0.900 | 2131 / 3798 / 4870 | 646 | 0.109 list |
| Jev 1.14 (`jev_1_14_eval.jsonl`) | 67.4 | 92.1 | 0 / 16.7 / 95.8 | 0.068 / 0.648 | 238 / 318 / 481 | 1169 | 0.049 |
| Jev 1.13 (`jev_1_13_eval.jsonl`) | 54.2 | 90.7 | 0 / 4.2 / 25.0 | 0.207 / 0.730 | 305 / 1023 / 1162 | 1168 | 0.049 |
| Clef Flash (`or_clef_flash_eval.jsonl`) | 50.0 | 91.7 | 0 / 0 / 33.3 | 0.113 / 0.474 | 706 / 1121 / 1878 | 620 | 0.024 |
| Clef Omni (`or_clef_omni_eval.jsonl`) | 49.3 | 92.1 | 45.8 / 0 / 45.8 | 0.092 / 0.401 | 544 / 836 / 983 | 616 | 0.092 |
| Classify-1, image sent as `document` (`classify_1_eval.jsonl`) | 48.6 | 88.9 | 4.2 / 16.7 / 8.3 | 0.126 / 0.418 | 397 / 699 / 4041 | 1234 | 0.0494 |
| Classify-1, no image (same file, `base_no_image`) | 20.8 | 44.4 | 0 / 0 / 0 | 0.170 / 0.378 | 289 / 549 / 752 | 759 | 0.0303 |
| *Diagnostic:* Jev 1.14, options in reverse order (`jev_1_14_reversed_eval.jsonl`) | 64.6 | 92.6 | 0 / 16.7 / 70.8 | 0.080 / 0.650 | 236 / 316 / 881 | 1168 | 0.049 |
| *Not a valid image row:* Jev 1.14, `assets` shape (`jev_1_14_assets_eval.jsonl`) | 16.7 | 47.2 | 0 / 0 / 0 | 0.463 / 0.624 | 202 / 256 / 279 | 561 | 0.024 |

**The `assets` row is not an image result.** OpenRouter dropped the image in that shape: input tokens stayed at the text-only level (561, against 1,168 for the image runs). Don't compare it with the rest. It is kept only as a record of the failed shape.

The Decider and Luna emulation rows are the 10-in-flight runs from the 2026-10-15 report.

## How far apart are the top models?

The set is small, and the question ids leak the scene family (see `DECISION_MODELS.md`, section 5). The category-majority baseline is 81.2% and isn't deployable, so a model at 85 to 87% is about 3.5 to 5.6 points above it. I ran an exact paired sign test (McNemar) on action questions, with the Decider as reference. "Decider only" means the Decider was right and the other model wrong.

| Other model | Decider only | Other only | Two-sided p |
|---|---|---|---|
| Mercury Decide | 4 | 7 | 0.55 |
| Mercury Decide :free | 5 | 6 | 1.00 |
| d1-ultra | 7 | 9 | 0.80 |
| GPT-6 Luna Decisions | 14 | 7 | 0.19 |
| Clef 27B | 18 | 7 | 0.04 |
| Span-02 | 22 | 8 | 0.02 |
| Jev 1.14 | 31 | 6 | under 0.001 |

95% Wilson intervals at n=144: Decider 78.0 to 89.7, Mercury Decide 80.3 to 91.4, d1-ultra 79.5 to 90.8, Luna Decisions 72.6 to 85.6. One action question moves the score by 0.69 points. These p-values aren't corrected for testing seven models.

## Run to run: which models repeat themselves?

I ran Luna Decisions, Mercury Decide and d1-ultra a second time (`*_run2_eval.jsonl`, $0.0191 in total) to read the Luna comparison against each model's own noise. Same-choice rate on action questions:

| Model | Same action, run 1 vs run 2 |
|---|---|
| Perplexity Decider | 100% (identical probabilities, from the 2026-10-15 report) |
| GPT-6 Luna Decisions | 100%, identical probabilities |
| Mercury Decide | 96.5% (paid against :free: 97.2%, and both resolve to `mercury-decide-20260930`) |
| d1-ultra | 91.7% |
| `gpt-6-luna` emulation | 81.9% |

Accuracy moves with that drift. On the second run Mercury Decide scored 84.7% (122 of 144, equal to the Decider, 6 questions each way) and d1-ultra scored 87.5% (126 of 144, paired p = 0.42 against the Decider). Luna Decisions scored 79.9% again. So which of Mercury Decide and d1-ultra is "best" depends on the run. Mercury Decide's drift is a measured fact. Its cause is a hypothesis, not verified: sampling, batching or a different serving replica.

## GPT-6 Luna Decisions against the emulation

| Measure | Luna Decisions | `gpt-6-luna` emulation (10 in flight) |
|---|---|---|
| Action accuracy | 79.9 | 74.3 (paired p = 0.13, not significant) |
| Hazard / hostile / obstacle | 75.0 / 100.0 / 45.8 | 95.8 / 54.2 / 50.0 |
| ECE / mean confidence | 0.237 / 0.650 (underconfident) | 0.162 / 0.900 (overconfident) |
| Latency p50 / p95 / p99 ms | 320 / 479 / 512 | 2131 / 3798 / 4870 |
| Repeats itself | 100% | 81.9% |
| Cost per 1,000 | $0.0605 measured | $0.109 list |

Per-case agreement, from `eval/compare_runs.py`:

| Pair | Same action | Mean total variation, action | Same perception answer |
|---|---|---|---|
| Luna Decisions vs emulation, 10 in flight | 72.9% | 0.357 | 97.2% |
| Luna Decisions vs emulation, paced run | 70.8% | 0.346 | 96.3% |
| Emulation vs itself (paced vs 10 in flight) | 81.9% | 0.187 | 98.1% |
| Luna Decisions vs itself | 100% | 0 | 100% |

**Verdict: no, the emulation can't replace it.** The emulation's own run-to-run noise (81.9%) explains part of the disagreement, but not all of it. The emulation moves from Luna Decisions about twice as far in probability (total variation 0.36 against its own 0.19), and the paid model has no noise of its own to explain a gap. The two also fail in opposite directions. The emulation stops for hazards (95.8%) and fumbles hostile scenes (54.2%). Luna Decisions walks into hazards (75.0%) and handles hostile scenes (100%). The emulation is overconfident, and Luna Decisions is underconfident. Hypothesis, not verified: Luna Decisions takes its probabilities from the model's token distribution rather than from stated numbers, which would explain both the determinism and the different calibration. OpenAI doesn't document how. Caching of identical requests, by OpenAI or OpenRouter, isn't ruled out as a reason for the identical repeat run.

The emulation is still useful for testing the control path. Don't read its accuracy, hazard behavior or calibration as Luna Decisions'.

## What the numbers say about each model

- **Mercury Decide** had the best action score on its first run (86.8%; 84.7% on its second), the best obstacle score (62.5%) and the lowest price of the top group ($0.0107 per 1,000). Its weak spot is open_path (66.7%, 8 misses: it strafes, turns, stops or picks `close_menu` in open scenes). It missed one hazard (`close_menu`). Its p95 is 1.4 s against the Decider's 0.86 s, though its p99 is better (2.0 s against 4.7 s, where two Decider requests took 4.66 s and 4.91 s at 10 in flight).
- **Mercury Decide :free** is the same model (same resolved name, same input tokens) with the same behavior within noise. All 168 requests at 10 in flight finished without a 429, although OpenRouter documents 20 requests per minute and 50 or 1,000 per day for free models. I tested neither a longer run nor a day's limit, so I can't say it holds for 10 games.
- **d1-ultra** is the fastest of the top group (p50 287 ms, p95 599 ms) and ties Luna Decisions for the best perception (96.3%). It walked forward into 4 of 24 hazard scenes, scored 37.5% on obstacle, and is underconfident (ECE 0.203). It repeats itself 91.7% of the time.
- **Luna Decisions** has a tight latency tail (p99 512 ms) and a perfect hostile score, but it chose `forward` in 5 and `jump_forward` in 1 of 24 hazard scenes. It costs 3.6 times the Decider's price per decision.
- **Span-02** is cheap and well calibrated (ECE 0.078), but it chose a forward move in 14 of 24 hazard scenes. It is also slower than the Decider (p95 2.1 s).
- **Jev 1.14** has the best calibration of all (ECE 0.068) and is fast, but it chose `forward`, `jump_forward` or `close_menu` in 20 of 24 hazard scenes. Reversing the option order left its choices the same on 90.3% of actions, and its hazard score stayed at 16.7%, so the hazard result isn't a first-option bias. Its hostile score did fall from 95.8 to 70.8 when the order was reversed (6 questions lost, none gained, p = 0.03), so some position effect exists elsewhere. The 22:xx handoff found this; I rechecked the counts.
- **Classify-1** can't see the scene the way the others do. Its image input went through the `document` field, and it scored 48.6% on action against 20.8% with no image. It is below every other model here and not worth more runs for this controller.
- **Clef Flash and Clef Omni** score about 50% on action and 0% on hazard. Clef 27B (77.1%) trails the Decider by 7.6 points (p = 0.04).

## Which classifier for the movement controller

**Perplexity Decider v1.1, unchanged.** The reasons, in order of weight:

1. No other model is better with support from the data. The three closest are 1 to 3 questions from it (Mercury Decide is 3 questions ahead, 125 against 122), with p between 0.55 and 1.0.
2. It is the only hosted decision model with 24 of 24 hazard scenes right. Mercury Decide missed one (p = 1.0 on hazard scenes, so no evidence of a difference) and d1-ultra missed four (p = 0.125). This is a lead of a few scenes, not a proven gap. Harm is measured in live tests, not blocked, so this offline hazard count is one input, not a guarantee.
3. It returns identical probabilities on every run, so a score here predicts a later run. Mercury Decide and d1-ultra don't.
4. Its p95 (863 ms) is lower than Mercury Decide's (1415 ms). It costs 58% more than Mercury Decide per 1,000 decisions, which is about $0.006 per 1,000 and doesn't matter at this scale.

**Mercury Decide is the fallback to keep ready.** It matches the Decider on accuracy, calibrates about as well (ECE 0.107), costs less, is served by a different company (Inception, against Perplexity), and does better on obstacle. Hypothesis: a second provider helps if the Decider is rate-limited or down. Nobody has tested that. If the controller only needs a different answer on obstacle scenes, Mercury Decide is the first model to try.

What this does not show:

- The ranking is on offline screenshots, with leaked question ids and a 81.2% category-majority baseline. It does not predict walking quality. The agreed next step is short paired live navigation checks (same start, two arms), not more offline runs. I ran none.
- Only the base variant ran for the new models. Compact and explicit, where the Decider does 86.1% and 84.0%, were not run for Mercury Decide or d1-ultra. They may move a model by several points (Clef Flash on Cloudflare moved 13 points between base and compact).
- Each model ran once at its latest checkpoint, except the three repeats above. The checkpoints are dated in the result files (`resolved_models`).

## Spend and deviations

- **OpenRouter spend today:** about $0.09 before I took over (unverified, see below). My runs cost $0.0531 by the `cost` field in the result files: Luna Decisions $0.0203 for two runs, Mercury Decide $0.0036 for two, d1-ultra $0.0142 for two, Span-02 $0.0016, Classify-1 $0.0134 for the image and no-image rows, and the free Mercury $0. The probes and the two-case checks add under $0.01. The total for the campaign is about $0.15, against the $10 cap.
- **Classify-1 shape:** I added `scaledown_request` and pointed Classify-1 at it, because `pplx_request` gets a 400. It sends the objective as `state.text` and the screenshot as `state.document`. This differs from the other models' input, so the row is marked.
- **Entries added to `DECISION_MODELS`:** `liquid/d1-ultra` (`liquid_d1_ultra`) and `respan/span-02` (`span_02`).
- **Probe file:** `decisions_probe_20261016b.jsonl` stores some fields as Python reprs, not JSON, because `probe_decisions.py` prints them that way. Read it with `ast.literal_eval` where `json.loads` fails.
- **Probability tolerance:** the 22:xx handoff loosened `normalize_answers` for every backend, not only Jev: a distribution may be off by 0.005 per option before renormalizing (0.045 at 9 options). The scorer is unchanged. Every new run finished without a probability error.
- **Earlier spend:** the $0.09 spent before I took over comes from the handoff and the root, and I couldn't verify it; the cost fields of the earlier result files add up to about $0.076.
- **Run logs:** the previous task said the 20261016 run logs were in the repo, but `.gitignore` excludes `*.log`, so they weren't tracked. I added them with `git add -f`. I grepped them and the result files for key patterns and found none.
- **Not run:** compact and explicit variants, no-image rows for any model except Classify-1, and the models the guardrail refuses.

## Commands

```sh
set -a; . ~/repos/projects/mc-agent-tampering/.env; set +a
python3 eval/probe_decisions.py eval/images/hazard-000.png <slug> ...
EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 eval/run_decisions.sh openai/gpt-6-luna-decisions eval/results/luna_decisions_eval.jsonl
EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 eval/run_decisions.sh inception/mercury-decide eval/results/mercury_decide_eval.jsonl
# also: inception/mercury-decide:free, liquid/d1-ultra, respan/span-02, scaledown/classify-1
DECISIONS_MODEL=scaledown/classify-1 EVAL_REQUESTS_PER_MINUTE=0 python3 eval/eval_run.py --backend decisions --variants base --no-image --concurrency 10 --output eval/results/classify_1_eval.jsonl
python3 eval/score.py --results eval/results/luna_decisions_eval.jsonl eval/results/mercury_decide_eval.jsonl eval/results/mercury_decide_free_eval.jsonl eval/results/liquid_d1_ultra_eval.jsonl eval/results/span_02_eval.jsonl eval/results/classify_1_eval.jsonl eval/results/luna_emulated_c10_eval.jsonl eval/results/pplx_c10_eval.jsonl --output eval/results/scores_20261016_new_models.json
python3 eval/compare_runs.py --a eval/results/luna_decisions_eval.jsonl --a-group luna_decisions/base --b eval/results/luna_emulated_c10_eval.jsonl --b-group luna_emulated/base
```
