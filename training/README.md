# training

Inkling's side of distillation, in Tinker's own Python (ADR-0046): token counts, the render and serving-parity check, supervised fine-tuning through Tinker and the sampled parse check of a checkpoint. The examples come from `bun tools/src/distill-export.ts` (`RUNBOOK.md`, "Training data for Inkling"). Datasets and checkpoints stay outside the repository.

```sh
uv sync                                              # once: tinker, tinker-cookbook and tml-renderers, pinned in pyproject.toml
uv run python check.py OUT/examples.jsonl            # render every example as Tinker trains on it; token distribution and cost; exit 1 if one is over 65,536 tokens, differs from serving or trains other tokens than meta.trained says
uv run python synthetic.py --out OUT/synthetic.jsonl   # synthetic SDK and mechanics examples from the repository's docs, each checked with the same render and serving-parity check; exit 1 if one fails
uv run python train.py file_path=OUT/train.jsonl validation_file_path=OUT/validation.jsonl log_path=CHECKPOINT_DIR num_epochs=1   # needs TINKER_API_KEY
uv run python check.py OUT/validation.jsonl --sample tinker://RUN/sampler_weights/final   # sample held-out tool-call prompts; exit 1 on any parse error; needs TINKER_API_KEY
```

- `synthetic.py` writes `examples.jsonl`-shaped conversations from the scenes in `scenes/` on SDK idioms and game mechanics. Each scene rests on phrases of the docs, and the generator stops if one is gone. Each example must pass `train.render_example` and `check.parity` before it is written. The programs read only what a player sees, never `coordinates` (ADR-0030). Its tool declaration, `scenes/tools.json`, is the main loop's tools as a teacher run declares them; `bun tools/src/synthetic-tools.ts` writes it from the sandbox's tool definitions, and a test fails when they drift apart.
- `tokens.py` serves the exporter's token counts over stdin and stdout. TMLv0 frames each message on its own, so a prompt's tokens are an empty prompt's plus each message's; the exporter sums them, and `check.py` renders the whole example to check the sum.
- Examples are rendered as native serving (the Inkling proxy's `server.py`) renders the same request: each conversation becomes the main loop's Anthropic request and is read by `tml_renderers`' `MessageList.from_anthropic_messages` and rendered by `renderers.Inkling2`, as serving does. Tool-call author names, the tool declaration ahead of the system prompt, `end_message` and the end-of-turn token are therefore serving's own. The cookbook's `tml_v0` renderer puts the system prompt first, so its prompts are not the prompts serving samples from.
- Examples train on the assistant messages marked `trainable`, rendered at thinking effort 0.9 unless `effort=` says otherwise; the effort is one system message, as the proxy sends it. Render at the effort the checkpoint will be served at, and pass the same `--effort` to `check.py`. The exporter counts tokens at 0.9.
- `mask_thinking=True` gives the thinking of every assistant message weight 0 and keeps it in the rendered history, so an adapter learns words and tool calls without learning the teacher's thinking length. Pass `--mask-thinking` to the exporter (or `synthetic.py`) and to `check.py` whenever training masks thinking: `meta.trained` then counts what trains, and `check.py` fails when its trained tokens differ from the sum of `meta.trained`.
- `train.py` reads the JSONL with `json`: the cookbook's `FromConversationFileBuilder` loads through an Arrow table, which cannot hold messages whose content is a string in one and a list of parts in another.

Training preserves unit loss weights per target token (`reduction="none"`), rather than normalizing each example. Only assistant messages may be marked `trainable`. Oversized examples fail before training operations; examples with no trainable targets (all thinking under `mask_thinking`, say) are skipped, and their count is logged.

## The synthetic pack beside an export

The pack has no validation side: train on it beside an export's `train.jsonl` and validate on the export's `validation.jsonl` alone. Pair the flags so both files train the same tokens: `synthetic.py --targets actions` (the default) with an export at `--thinking actions` (its default), or `synthetic.py --targets thinking` with `--thinking thinking`, both with `--mask-thinking` when training sets `mask_thinking=True`. `train.py` reads one file, so concatenate them:

```sh
cat OUT/train.jsonl OUT/synthetic.jsonl > OUT/train-with-synthetic.jsonl
uv run python check.py OUT/train-with-synthetic.jsonl
uv run python train.py file_path=OUT/train-with-synthetic.jsonl validation_file_path=OUT/validation.jsonl log_path=CHECKPOINT_DIR
```

## The split

The exporter writes `OUT/train.jsonl` and `OUT/validation.jsonl` beside `OUT/examples.jsonl`, split by episode within each task (`--validation-share`, `--split-seed`), and each run's side and episode in `OUT/runs.jsonl`. An episode is one attempt: a team's players share their team run's, a continued run's segments share their first segment's, and any other run is its own. `--validation-share` is the fraction of episodes held out, not of player records, and every run of an episode goes to one side. The split was by run before 2026-12-12, so a team's players and a run's segments could land on both sides; held-out results from those exports are not comparable with later ones, so re-export a baseline before comparing. `--task-share` defaults to 1, which caps no task; `--task-share 0.5` caps each task at half of the trained tokens. Runs stay whole, so the cap is a best effort that can miss the share: check `audit.taskShare.met` in `stats.json` (null when no trained token is kept). A run that trains no token is neither capped nor split, and an export with an empty train side writes no file. `--summary-share` is a maximum in each file; `audit.files` in `stats.json` gives the summary and task shares of `train.jsonl`, `validation.jsonl` and both as written. The exporter warns whenever one task has over half of the trained tokens, with or without `--task-share`. Segments from the same run share prefixes, so a run's examples all go to one side too. For recipe comparisons, export each variant with the same seed over the same runs, so the held-out runs match, and confirm that neither file is empty.

## Recipe

Defaults are one epoch, batch size 8, rank 32, learning rate `1e-4` and linear decay. The pinned cookbook 0.7.1 identifies Inkling-2-Mini as 26B total / 5B active parameters and gives a calibrated LoRA SFT starting rate of `5.4e-4` through `hyperparam_utils.get_lr`. Its generic `supervised.train.Config` default is `1e-4`. The calibration assumes matching data, batch size, steps, rank and optimizer; it does not establish an optimum for these unit-weight, long-context examples.

`validation_file_path` is optional. When supplied, the full held-out file is scored every `eval_every` steps, default 1. Validation uses batched forward-only cross entropy on the training client. It does not generate samples, export temporary sampler weights, backpropagate or update the optimizer. Forward evaluation still adds service work proportional to the held-out tokens and evaluation frequency. Keep train and validation runs disjoint when preparing the files.

Validation and training NLL are token-weighted means over the positive-weight target tokens, not means over examples or batches. Each step's validation observes the same pre-update weights as its training loss. Step 0 measures initial weights. After training, a separate forward-only evaluation loads the final state and measures the post-update weights. Set `final_validation=False` to skip this extra client initialization and held-out pass. Validation submits all held-out batches before awaiting results. The loop keeps the cookbook's one-batch submission lookahead; Tinker executes a client's requests in submission order, so each validation follows the previous optimizer update. Set `eval_every=1` for a validation value on every training row; a larger value intentionally leaves gaps.

## Outputs

The cookbook writes under `log_path` without an external metrics service:

- `metrics.jsonl` has one row per training step, with zero-based `step`, `train_mean_nll`, `learning_rate` and, on evaluated steps, `validation_mean_nll`.
- `checkpoints.jsonl` records `state_path` and `sampler_path` as `tinker://` paths. Its `name="final"` record contains both the resumable training state and final sampler weights, retained without a TTL. Periodic checkpoints use the cookbook's seven-day TTL.
- `final_validation.jsonl` records the post-training `validation_mean_nll`, `optimizer_step` equal to the completed update count, and the final `state_path` and `sampler_path`. It is separate from pre-step metrics. Re-running a completed checkpoint skips this pass when its state path and completed update count already have a record.
- `config.json` records the effective recipe. Use a new `log_path` for an independent run; an existing checkpoint directory resumes its saved training state.

## Checks before live play

`check.py` without `--sample` also checks each trainable assistant message against serving: the training tokens before it must be the prompt serving renders for the same request, and its trained tokens must parse back, with serving's parser, into the message the teacher sent. `differsFromServing` lists the examples that fail.

`check.py --sample MODEL` checks a checkpoint (a `tinker://` sampler path) or a base model before it reaches live Minecraft. From the held-out file it takes the requests before each trainable assistant message with a tool call, `--limit` of them (64) in a seeded sample, renders each as serving does, samples `--samples` replies per prompt through Tinker with serving's stop token and `--max-tokens` (8192), and parses each with serving's parser. `failures` counts `tool_json` (tool-call JSON syntax), `tool_author` (an author name the parser rejects, or a tool the request does not declare), `unknown_content_type`, `unconvertible` (no Anthropic form, such as a text tool call) and other `parse_error`s; `failed` shows the first `--show` replies. Any failure, or no prompts, exits 1. Replies cut off at `--max-tokens` are counted as `truncated` and do not fail. Pass the `--effort` the checkpoint is served at.

Run the offline checks with `uv run python -m unittest -v test_train test_check test_synthetic`, or `uv run pytest`. They render with the real tokenizer and renderer, mock Tinker, and need no network or API key.
