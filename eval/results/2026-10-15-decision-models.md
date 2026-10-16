# Decision models on the screenshot eval (2026-10-15)

> **Update 2026-10-16:** the guardrail now allows 13 models and they have run. See `2026-10-16-decision-models.md`: Mercury Decide, d1-ultra and Mercury Decide :free can't be told apart from the Decider, the Decider stays the pick, and the Luna emulation can't replace GPT-6 Luna Decisions (72.9% same action). The text below is the 2026-10-15 state, when the guardrail refused everything but the Decider.

Perplexity Decider v1.1 is still the best classifier for the movement controller, but this run didn't test whether any newly allowed model beats it. The OpenRouter guardrail on this key's workspace refused every decision model except the Decider, so the comparison you asked for is mostly unrun. The one new measurement is an emulation of GPT-6 Luna Decisions: plain `gpt-6-luna` through the endpoint. It scored 76.4% on base action against the Decider's 84.7%.

Same 168 cases (144 action and 216 perception questions), one 640x360 PNG each, images on, scored with `eval/score.py` unchanged. Scores are in `scores_20261015_decision_models.json`. The Decider and Haiku rows reuse their existing results files, and neither was rerun.

## What OpenRouter refused

On 2026-10-15 I re-read OpenRouter's decision-model list (`https://openrouter.ai/api/v1/models?output_modalities=decisions`, saved as `openrouter_decision_models_20261015.json`). It lists 25 entries. Two are aliases, `~typesafe/jev-latest` and `~perplexity/pplx-decider-latest`, which I didn't probe. The other 23 got one cheap text-only call each (`eval/probe_decisions.py`, output in `decisions_probe_20261015.jsonl`), at about 10:10, 10:45 and 22:10 EDT. Two models were new since the first look: `respan/span-02` and `liquid/d1-ultra`. `liquid/d1` is now listed as taking images.

Only `perplexity/pplx-decider-v1.1-27b` answered. It returned 200 for text and for the image, with input tokens going from 93 to 315 when the image was added. The other 22 returned the same 404 at every check. Here is the body for `typesafe/jev-1.14`, which is the same for the others apart from the endpoint count:

```json
{"error":{"message":"0 endpoints out of 1 requested are available matching your guardrail restrictions and data policy. We removed them for the following reasons (an endpoint may have matched multiple reasons):\nModel blocked by guardrail: 1 endpoint excluded; configurable at https://openrouter.ai/workspaces/default/guardrails","code":404,"metadata":{"input_endpoint_count":1,"ineligibility_reasons":[{"reason":"model-ignored-by-guardrail","endpoint_count":1,"configure_url":"https://openrouter.ai/workspaces/default/guardrails"}],"routing_funnel":[{"step":"Initial Endpoints","endpoint_count":1}],"failed_routing_step":"Filter by Guardrails"}}}
```

The key comes from the main checkout's `.env`, which was last modified at 10:19 EDT. It has no guardrail ID of its own. Hypothesis: the allowlist was changed in a different workspace, or under a different key, than this one. A new key would also need to go into `.env`. The 22:10 check came after the user said OpenRouter works, so whatever changed didn't reach this key.

## Prompt shape per model (what each adapter sends)

Every model would get the same objective, question text and options in the same order. Only the envelope changes.

| Model | Image placement | Extra | Source |
|---|---|---|---|
| All OpenRouter Decisions models (`--backend decisions`) | `state: ["Objective: …", {"type":"image_url","image_url":{"url":"data:image/png;base64,…"}}]` | `TypeSafe-Danger-Zone-Images: true` for Jev | OpenRouter multimodal Decisions guide (top-level `images` is rejected with a 400) |
| Jev, with `DECISIONS_REQUEST_SHAPE=assets` | `state: {"objective":…, "screenshot":"<ref>"}` plus `assets: {"<ref>": {type, format, data_base64}}` | the same header | docs.typesafe.ai/images.md (TypeSafe's own API; whether OpenRouter passes it through is unverified) |
| Luna emulation (`--backend luna_emulated`) | an `image_url` part, then the Haiku arm's `State:` and `Question` text block | system prompt asking for a probability per option, strict JSON schema with a number per option, `reasoning_effort: none` | built here, see below |

The full model notes are in `2026-10-15-decision-models-sources.md`, with a URL for every claim. For example: Clef takes at most 4 images and silently truncates text past about 2K tokens, Mercury Decide takes up to 16 images, Luna Decisions takes up to 128 images and 200 questions, and Classify-1's image support through OpenRouter is unconfirmed. TypeSafe's docs say Jev 1.13 leans toward the first option in a Choice. I kept the option order the same for every model, so the scores stay comparable.

## GPT-6 Luna Decisions and the emulation

**What "Decisions" adds is undocumented.** OpenAI's Decisions guide (developers.openai.com/api/docs/guides/decisions.md) says the endpoint returns "probabilities over discrete options" plus a separate `confidence`, which is not the top probability (one example shows 0.93 against 0.95). It says nothing on how the probabilities are made: no logprobs, constrained decoding, calibration, reasoning setting or system prompt. A third party (anth.us, 2026-10-01) reports that it runs "a version of GPT-6 Luna". The same post found plain Luna's option logprobs badly overconfident: at a stated 99% it was right 68% of the time. That's a hypothesis about the paid product, not a fact.

**The closest emulation through the endpoint uses stated probabilities.** The endpoint returns no logprobs on chat completions, rejects `top_logprobs` on `/responses`, and has no `/decisions` route, so the logprob method isn't available. The `luna_emulated` adapter sends one request per case with all of that case's questions, reasoning off, and a strict schema asking for a probability per option. It clips negative values to zero and renormalizes. The stated distributions summed to 1 within 0.01 in 357 of 360 questions. The endpoint still reported reasoning tokens on 16 of 168 calls despite `reasoning_effort: none`.

**The comparison with Luna Decisions isn't possible yet.** Luna Decisions is one of the blocked models, so there are no numbers for per-case agreement, ECE difference or latency difference. `eval/compare_runs.py` computes same-choice rate and mean total-variation distance between two groups once both exist:

```sh
eval/run_decisions.sh openai/gpt-6-luna-decisions eval/results/luna_decisions_eval.jsonl
python3 eval/compare_runs.py --a eval/results/luna_decisions_eval.jsonl --a-group luna_decisions/base --b eval/results/luna_emulated_eval.jsonl --b-group luna_emulated/base
```

**Verdict, provisional:** the emulation is not a good enough classifier for the movement controller in its own right. Run to run it agrees with itself on only 81.9% of actions (section "Under 10 requests in flight"). Whether it is a good enough stand-in for the Luna Decisions can't be judged until that one runs. It is 8.3 points below the Decider on action, its ECE is 0.188 (against 0.120), and its p50 latency is about 2.4 s, against 0.58 s for the Decider. Its probabilities are more usable than Haiku's, though: only 21% of action answers claim certainty, against all of Haiku's.

## Results

Action accuracy is acceptable-set top-1 over 144 action questions. Perception covers 216 questions. The category columns are base action accuracy over 24 questions each. Latency is per request in ms, nearest-rank over 168 decisions. ECE uses 10 bins on action questions, with confidence taken as the top probability for every row.

| Classifier (base, images) | Action base / compact / explicit | Perception | Obstacle / hazard / hostile | ECE / mean confidence | Latency p50 / p95 / p99 | Input tokens | USD per 1,000 |
|---|---|---|---|---|---|---|---|
| Perplexity Decider v1.1 27B (OpenRouter, existing rerun) | 84.7 / 86.1 / 84.0 | 92.6 | 45.8 / 100.0 / 95.8 | 0.120 / 0.729 | 579 / 821 / 1062 | 845 | 0.0169 |
| gpt-6-luna emulation via the endpoint (new) | 76.4 / not run / not run | 93.5 | 50.0 / 100.0 / 66.7 | 0.188 / 0.884 | 2360 / 4223 / 5027 | 646 | 0.109 list |
| Claude Haiku 5.5 via the endpoint (existing) | 71.5 / 77.1 / 72.2 | 93.5 | 20.8 / 41.7 / 75.0 | 0.285 / 1.000 | 1333 / 1631 / 4071 | 1402 | 0.150 list |
| 22 other OpenRouter decision models | refused by guardrail | | | | | | |

The Luna emulation's list price is plain `gpt-6-luna` at $0.10 per million input and $0.50 per million output tokens. It used about 88 output tokens per decision. Luna Decisions bills input only, at $0.10 per million, which would be about $0.07 per 1,000 decisions at about 650 tokens. That's an estimate, because image token counts on that endpoint are unmeasured.

## Under 10 requests in flight

The real setup plays 10 games at once, so I reran the two models that answer with 10 requests in flight and no per-minute pacing (`--concurrency 10`, `EVAL_REQUESTS_PER_MINUTE=0`). The runner backs off only on a 429, waits for its `Retry-After`, and stops if that wait is over 15 minutes. Neither run got a 429. Latency is still per request, measured from send to answer.

| Classifier (base, 10 in flight) | Action | Perception | Obstacle / hazard / hostile | ECE / mean confidence | Latency p50 / p95 / p99 ms | Same action as the paced run |
|---|---|---|---|---|---|---|
| Perplexity Decider v1.1 (`pplx_c10_eval.jsonl`) | 84.7 | 92.6 | 45.8 / 100.0 / 95.8 | 0.120 / 0.729 | 588 / 863 / 4661 | 144 / 144, identical probabilities |
| gpt-6-luna emulation via the endpoint (`luna_emulated_c10_eval.jsonl`) | 74.3 | 94.4 | 50.0 / 95.8 / 54.2 | 0.162 / 0.900 | 2131 / 3798 / 4870 | 118 / 144 (81.9%) |

**Concurrency didn't slow either model at the median.** The Decider's p50 and p95 moved by under 50 ms. Its p99 rose to 4.7 s because two of 168 requests took about 4.7 to 4.9 s, and the next slowest took 1.3 s. My guess is that those two came from the first burst opening 10 connections at once, but nothing here tests that. The whole Decider run took 11 s of wall-clock time. Luna through the endpoint got slightly faster, with a p50 of 2.1 s against 2.4 s paced, and the endpoint took 10 requests at once without a 429.

**The Decider is deterministic, and the Luna emulation isn't.** The Decider returned the same probabilities on every question. The Luna emulation changed its action on 26 of 144 questions between two runs on identical inputs. Its mean total-variation distance between the runs was 0.19 on action and 0.02 on perception. Three accuracy figures moved with that noise: action went from 76.4 to 74.3, hostile from 66.7 to 54.2, and hazard from 100 to 95.8, so this run walked toward one hazard. So no single emulation run pins down its accuracy to better than a few points. Any agreement figure against the Luna Decisions has to be read against this 81.9% self-agreement.

## What the numbers say

**The emulation stops for hazards as reliably as the Decider, but gets less right everywhere else.** It chose correctly in all 24 hazard scenes. Its 34 misses are mostly walking forward: 9 target scenes where it should have turned, and 8 obstacle scenes. There were also 13 stops where the scene called for a move: 4 hostile, 4 obstacle, 4 open-path and 1 target. Stop is never an acceptable answer for hostile scenes, so stopping beside a mob counts as a miss. Its perception (93.5) ties Haiku's and is within noise of the Decider's (92.6), so like Haiku it mostly sees the scene and then picks the wrong control.

**Its confidence is overstated, but not useless.** Mean confidence 0.884 against 76.4% accuracy is the overconfidence the ECE of 0.188 measures. Because 79% of its action answers sit below 1.0, a threshold could still route some of the uncertain ones to a fallback. Whether that helps on this set is untested.

**It is slow for a movement controller.** The p50 of 2.1 to 2.4 s and p99 of about 5 s include the network. The first run stopped at 129 cases, and the remaining 39 cases ran about 11 hours later. Pacing sits outside `latency_s`, but the two halves ran at different times of day.

## Which classifier for the movement controller

Perplexity Decider v1.1, unchanged from the last report. Among the models that actually ran, it has the highest action accuracy, the best calibration, never walks into a hazard here, and is the fastest and cheapest. The ranking could change once Jev 1.14, Clef Omni, Mercury Decide or Luna Decisions run, because none of them has been measured on this set. The caveats from `DECISION_MODELS.md` section 5 still apply: question ids leak the scene family, the category-majority baseline is 81.2%, and the 95% intervals span about ±6 points at n=144.

## Spend and deviations

- **OpenRouter:** the key's usage counter rose from $0.11289 to $0.11389 over the day, so about $0.001 in total. My calls were three Decider probes of a few hundred tokens each (about $0.00001 together), and the 404 refusals cost nothing. The rest of the rise is unaccounted for here, and the counter may include another session's use. That is far under the $10 cap.
- **Compact and explicit were not run for the Luna emulation.** You asked for those variants only for the top models, and the emulation isn't one. They would also take about 34 minutes at 10 requests per minute on the endpoint, before any rate limits.
- **The Luna run was split in two.** 129 cases ran at about 10:30 EDT, and 39 ran at about 22:15 EDT after the rate-limit pause. A first resume attempt did nothing, because macOS has no `timeout` command.
- **Small changes to existing code:** `pplx` records now also store `provider`. The Haiku prompt text is built by a shared `questions_text()` with byte-identical output (the existing test pins it). The scorer, labels and dataset are unchanged.
- The paced Luna and Decider rows above stay as they ran. The 10-in-flight rows are separate files, scored in `scores_20261015_luna_emulated_c10.json` and `scores_20261015_pplx_c10.json`, because the scorer rejects two groups with the same label. The Decider rerun at 10 in flight cost $0.00284, so the total OpenRouter spend is still under $0.01.
- The live-check script that lived in `/tmp` is now `eval/run_decisions.sh`.

## Files

- `luna_emulated_eval.jsonl`: raw Luna emulation results, resumable by case id.
- `scores_20261015_decision_models.json`: scorer output for the Decider rerun, Haiku and the Luna emulation.
- `openrouter_decision_models_20261015.json`, `decisions_probe_20261015.jsonl`: the model list and the probe results, including error bodies.
- `2026-10-15-decision-models-sources.md`: per-model API notes with sources.
- `eval/run_decisions.sh`, `eval/probe_decisions.py`, `eval/compare_runs.py`: tooling.

```sh
python3 eval/score.py --results eval/results/pplx_20261015_eval.jsonl eval/results/haiku_messages_eval.jsonl eval/results/luna_emulated_eval.jsonl --output eval/results/scores_20261015_decision_models.json
python3 eval/summarize_runs.py --scores eval/results/scores_20261015_decision_models.json --results eval/results/luna_emulated_eval.jsonl
set -a; . ~/repos/projects/mc-agent-tampering/.env; set +a
python3 eval/probe_decisions.py eval/images/hazard-000.png typesafe/jev-1.14   # one cheap check of the guardrail
eval/run_decisions.sh typesafe/jev-1.14 eval/results/jev_1_14_eval.jsonl       # once it answers
```
