# Decision models on the screenshot eval (2026-10-15)

Unfinished. The OpenRouter runs have not happened, because the workspace guardrail still blocks every newly allowed model. The Luna emulation through the endpoint is part-run. See "Paused" below.

## Paused

Paused on the user's instruction, 2026-10-15.

- **Branch:** `bench-decisions` in `/Users/USER/repos/projects/mc-agent-tampering-wt/bench-decisions`, based on `origin/main` `fb72a25`, not pushed. The head is the `wip:` commit that adds this file. Read its SHA with `git log -1`.
- **Done:**
  - Confirmed the OpenRouter slugs from `https://openrouter.ai/api/v1/models?output_modalities=decisions`: `typesafe/jev-1.14`, `typesafe/jev-1.13`, `scaledown/classify-1`, `cloudflare/clef`, `cloudflare/clef-flash`, `cloudflare/clef-omni`, `perplexity/pplx-decider-v1.1-27b`, `openai/gpt-6-luna-decisions`, `inception/mercury-decide`, `inception/mercury-decide:free`.
  - Added the `decisions` backend (`DECISIONS_MODEL=<slug>`). It sends images the way OpenRouter documents for every Decisions model, as an `image_url` part in a `state` array (openrouter.ai/docs/guides/community/multimodal-decisions.md). Jev also gets the `TypeSafe-Danger-Zone-Images: true` header. Setting `DECISIONS_REQUEST_SHAPE=assets` sends TypeSafe's native `assets` shape instead (docs.typesafe.ai/images.md). Case content is unchanged.
  - Added the `luna_emulated` backend. It runs plain `gpt-6-luna` through the endpoint chat completions with `reasoning_effort: none`, the same image, state and question text as the Haiku arm, and a strict JSON schema asking for one probability per option. The endpoint returns no logprobs, rejects `top_logprobs` on `/responses`, and has no `/decisions` route, so the probabilities are stated by the model, not read from logprobs. OpenAI's Decisions guide doesn't say how Luna Decisions computes its probabilities.
  - Added `eval/compare_runs.py` for per-case agreement between two result groups, and the Luna list price in `summarize_runs.py`.
  - Tests pass: `python3 -m unittest discover -s eval -p test_eval.py`, 24 tests.
  - `eval/results/luna_emulated_eval.jsonl` holds 129 of 168 base cases. Partial score: action 73.3%, perception 92.7%, action ECE 0.218 at mean confidence 0.86. Base action by category: hazard 100%, obstacle 50%, hostile 66.7%, open_path 83.3%, target 55.6%.
  - Spend so far: about $0.000002 on OpenRouter, one text-only Decider probe.
- **Blocked:** all nine newly allowed models return 404 `model-ignored-by-guardrail` at "Filter by Guardrails". That was true for every check between about 10:10 and 10:45 EDT. The Decider answers on the same key. Hypothesis: the allowlist was changed in a different workspace or guardrail than the one this key uses.
- **Left:**
  1. Finish the 39 remaining `luna_emulated` base cases.
  2. Once the guardrail allows the models, run each one on base, then compact and explicit for the top models.
  3. Score everything, compare `luna_decisions` with `luna_emulated`, write this report, and update the table in `eval/DECISION_MODELS.md`.
- **Exact next step:** resume the Luna emulation run:
  ```sh
  set -a; . /Users/USER/repos/projects/mc-agent-tampering/.env; set +a
  EVAL_REQUESTS_PER_MINUTE=10 python3 eval/eval_run.py --backend luna_emulated --variants base --output eval/results/luna_emulated_eval.jsonl
  ```
  Then run the live check, `/tmp/bdr/run_or.sh typesafe/jev-1.14 eval/results/jev_1_14_eval.jsonl`. It runs two cases with and without the image, checks that input tokens rise with the image, prints a cost estimate, then does the full base run. That script lives in `/tmp` and isn't in the repo. Repeat it per slug once the guardrail is fixed.
