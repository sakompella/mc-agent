# Jev 1.14, Perplexity Decider and Claude Haiku 5.5 on the screenshot eval (2026-10-15)

The Decider is still the best classifier for the movement controller. Haiku 5.5 sees the scenes about as well as the Decider does, but it walks forward into hazards and reports full confidence every time. Jev 1.14 could not be run, because the OpenRouter workspace guardrail blocks TypeSafe models (see "Jev 1.14" below).

Same 168 cases, 144 action and 216 perception questions, one 640x360 PNG each, images on. Scored with `eval/score.py` unchanged, so the numbers compare directly with `eval/scores.json`. The new scores are in `scores_20261015_jev_decider_haiku.json` because the Decider rerun has the same backend label (`pplx`) as the earlier run, and the scorer rejects duplicate groups.

## What is new from Jev

- **Jev 1.14** (`jev-1.14.0`, OpenRouter `typesafe/jev-1.14`, endpoint `typesafe/jev-1.14-20261014`) came out 2026-10-14. TypeSafe describes it as small, broad improvements, most of all in multilingual support. It adds a `box` question type (one bounding box) and context beyond the production limit behind `TypeSafe-Danger-Zone-Long-Context: true`. `jev-preview` points at it now, and `jev-latest` moves to it a week after the post. Jev 1.13 stays available with 60 days' notice before deprecation. Source: [TypeSafe blog, "Jev: For the builders AND dreamers"](https://typesafe.ai/blog/jev-1-14).
- **Images**: TypeSafe says Jev 1.13 "was multimodal all along", and both 1.13 and 1.14 now accept images, but only with the header `TypeSafe-Danger-Zone-Images: true`. On TypeSafe's own API, images go in a top-level `assets` map and are referenced by string from `state`, `instructions` or `criteria`. They must be PNG or JPEG, 256 to 1568 px per side, 78,400 to 2,458,624 total pixels, at most 16 MiB each. They are billed as input tokens at the text price. Our 640x360 frames are within limits. The feature is labelled "Dreamer-ready", meaning not yet recommended for production. Sources: [docs.typesafe.ai/go/images](https://docs.typesafe.ai/go/images), [MarkTechPost write-up](https://www.marktechpost.com/2026/10/14/typesafe-ai-jev-1-14-images-box-long-context/).
- **OpenRouter listing**: `typesafe/jev-1.14` is `text+image->decisions`, $0.042 per million input tokens, output free, 262,144-token context. Read from `https://openrouter.ai/api/v1/models/typesafe/jev-1.14/endpoints` on 2026-10-15.
- This is TypeSafe's own Jev. The earlier "OpenJev" row (`openjev-latest` on Codiv) is a separate open clone on DiffusionGemma 26B, so its 58.3% says nothing about Jev 1.14.
- **Decider**: there is no newer Decider. OpenRouter still lists only `perplexity/pplx-decider-v1.1-27b` (resolved `pplx-decider-v1.1-27b-20261006`), and every response today resolved to that checkpoint. Source: [OpenRouter model page](https://openrouter.ai/perplexity/pplx-decider-v1.1-27b).

## Jev 1.14: blocked, and what to do

Every Jev call through OpenRouter (1.14 and 1.13, text-only and with images) returns 404 `model-ignored-by-guardrail` at the routing step "Filter by Guardrails". The key works: the Decider answers on the same key. There is no TypeSafe key in `.env`. To unblock it:

1. Open https://openrouter.ai/workspaces/default/guardrails and allow the TypeSafe provider, or the `typesafe/jev-1.14` model, for the workspace that owns `OPENROUTER_API_KEY`. That guardrail page is the one the error names. I didn't read the guardrail settings, so I can't say which rule matches; the 404 doesn't name it.
2. Then run a live check before the full run. The `jev` backend sends images the way the Decider takes them on OpenRouter (an `image_url` part in a `state` array) plus the image header. Nobody has confirmed that OpenRouter passes this shape through to Jev. Run `--limit 2` with and without `--no-image`, and check that `usage.input_tokens` rises by several hundred tokens when the image is sent. If it doesn't, the image is being dropped.

```sh
set -a; . ~/repos/projects/mc-agent-tampering/.env; set +a
python3 eval/eval_run.py --backend jev --variants base --limit 2 --output /tmp/jev_check.jsonl
python3 eval/eval_run.py --backend jev --variants base --limit 2 --no-image --output /tmp/jev_check_noimg.jsonl
python3 eval/eval_run.py --backend jev --output eval/results/jev_1_14_eval.jsonl
```

Estimated cost of all three variants: about 504 decisions × ~900 tokens × $0.042 per million ≈ $0.02.

## How Haiku 5.5 ran and how its answers become probabilities

- **Route**: the Anthropic Messages API, `POST $ANTHROPIC_BASE_URL/v1/messages` (host `model-endpoint.example`), with the key from `ANTHROPIC_API_KEY` in the main checkout's `.env`. Model `claude-haiku-5-5`, thinking disabled. Every record carries `usage.route = "model-endpoint.example"`, `usage.api = "anthropic-messages"` and `usage.resolved_model = "claude-haiku-5-5"`.
- **Request**: the same body that `agent-ts/src/policy/haiku-mock.ts` builds, reimplemented in Python (`haiku_request` in `eval/adapters.py`). It has the system prompt, the image block, then `State:\n{"objective":...}` and one `Question <id>: <text>` block per question listing `- choice: description`. It uses structured output (`output_config.format` as a JSON schema with one enum per question), `max_tokens` 128 and no temperature.
- **Probabilities**: Haiku names one choice per question, so probabilities are vote shares over samples, as `tally` in haiku-mock.ts computes them. The agent runs the mock with one sample, and so did this benchmark, so every distribution is one-hot. The chosen answer gets 1.0 and the rest get 0. So mean confidence is 1.0 and ECE equals the error rate on whichever bins are used. Brier is the squared distance of a one-hot vector. Top-2 is meaningless, because the second choice is just the first zero-probability id in schema order. `HAIKU_SAMPLES=k` gives k-sample vote shares if a calibration study is wanted (k times the calls).
- **Latency** covers the HTTP round trip, with no pacing. Runs were paced at 20 requests per minute and logged no retries.
- **Cost**: the table shows the list price, at $0.10 per million input and $0.50 per million output tokens ([Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)). Mean output was about 19 tokens per decision.

## Results

Action accuracy is acceptable-set top-1 over 144 action questions. Perception covers 216 questions, including the all-no underwater check. The per-category columns are base action accuracy over 24 questions each. Latency is per request in ms, nearest-rank over 168 decisions.

| Classifier | Action base / compact / explicit | Perception base | Base action: obstacle / hazard / hostile |
|---|---|---|---|
| Perplexity Decider v1.1 27B (rerun 2026-10-15) | 84.7 / 86.1 / 84.0 | 92.6 | 45.8 / 100.0 / 95.8 |
| Claude Haiku 5.5 via the endpoint | 71.5 / 77.1 / 72.2 | 93.5 | 20.8 / 41.7 / 75.0 |
| Jev 1.14 (OpenRouter) | blocked | blocked | blocked |

| Classifier (base) | Action ECE / mean confidence | Latency p50 / p95 / p99 ms | Input tokens | USD per 1,000 |
|---|---|---|---|---|
| Perplexity Decider v1.1 27B | 0.120 / 0.729 | 579 / 821 / 1062 | 845 | 0.0169 |
| Claude Haiku 5.5 via the endpoint | 0.285 / 1.000 | 1333 / 1631 / 4071 | 1402 | 0.150 list |

Other variants: Decider compact ECE 0.160, explicit 0.141; Haiku compact 0.229, explicit 0.278. Haiku's p50 for compact and explicit was 1282 and 1223 ms.

## What the numbers say

**The Decider rerun matches 2026-10-09 exactly on accuracy, but not on latency.** It is the same checkpoint and returns identical action and perception accuracy and ECE on all three variants. Its p50 rose from 343 ms to 579 ms and its p95 from 628 to 821 ms. Hypothesis: OpenRouter or provider load at run time. Nothing here tests that.

**Haiku fails where the controller most needs to be right.** Of its 41 base action misses, 14 are hazard scenes and 16 obstacle scenes where it chose `forward`, and 6 are hostile scenes, also `forward`. On the same hazard scenes it named the hazard correctly in 23 of 24. So it sees the lava or the pit and still walks on, at stated confidence 1.0. The Decider got all 24 hazard actions right at base. Haiku leads on perception by under one point (93.5 against 92.6). That is two questions out of 216 and within noise.

**Haiku's confidence can't gate anything.** With one sample, every answer claims 1.0, so a controller that falls back or stops below a confidence threshold never triggers. The Decider's probabilities are usable: its ECE is 0.120 and its mean confidence of 0.729 is close to its 84.7% accuracy.

**Cost and speed both favour the Decider.** It is about 2.3 times faster at p50, its p99 is about a quarter of Haiku's, and it costs about a ninth of Haiku's list price per decision. The run was paced at 20 requests per minute, the adapter's default.

## Which classifier for the movement controller

Perplexity Decider v1.1. It beats Haiku on action accuracy (Jev did not run), never walks into a hazard on this set, gives calibrated probabilities the controller can threshold, and is the fastest and cheapest of the two that ran. Haiku 5.5 remains a fair stand-in for testing the control path (ADR-0019), but not for anything near hazards. Jev 1.14 is untested, and the ranking could change once it runs.

The caveats from `DECISION_MODELS.md` section 5 still apply to every row. Question ids reveal the scene family, so a no-pixel prior gets 64.6%. The category-majority baseline is 81.2%. The 95% intervals at n=144 span roughly ±6 points. Treat 84.7% as a ranking signal on this set, not proof of control quality.

## Spend and deviations

- Decider: $0.008705 for 504 decisions (OpenRouter's `cost` field), plus one text-only live check of $0.0000018. Jev: $0, since every call was refused at routing. Total under $0.01, against a $3 cap.
- The Haiku runs restarted twice, on instruction from the coordinator. The first partial run (63 base rows) and the second (132 base rows) both went through the endpoint's `/v1/messages` at `model-endpoint.example`. They were discarded because their records lacked the route and API fields. All 504 rows in `haiku_messages_eval.jsonl` come from the final configuration. Four base rows from the third run were written while the key was still read as `MODEL_API_KEY`; they were kept.
- I didn't change the scorer, the labels or the dataset. Two things in the adapters did change: `post()` (pacing and retry) is now its own method, and HTTP 529 counts as retriable.

## Files

- `eval/results/pplx_20261015_eval.jsonl`, `eval/results/haiku_messages_eval.jsonl`: raw results, resumable by case id and variant.
- `eval/results/scores_20261015_jev_decider_haiku.json`: scorer output for both.
- `eval/summarize_runs.py`: prints the table columns from a scores file plus result files. On the 2026-10-09 Decider file it reproduces the earlier row exactly.

```sh
python3 eval/score.py --results eval/results/pplx_20261015_eval.jsonl eval/results/haiku_messages_eval.jsonl --output eval/results/scores_20261015_jev_decider_haiku.json
python3 eval/summarize_runs.py --scores eval/results/scores_20261015_jev_decider_haiku.json --results eval/results/pplx_20261015_eval.jsonl eval/results/haiku_messages_eval.jsonl
```
