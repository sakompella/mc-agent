# training

Inkling's side of distillation, in Tinker's own Python (ADR-0046): token counts, the render check and supervised fine-tuning through Tinker. The examples come from `bun tools/src/distill-export.ts` (`RUNBOOK.md`, "Training data for Inkling"). Datasets and checkpoints stay outside the repository.

```sh
uv sync                                              # once: tinker and tinker-cookbook, pinned in pyproject.toml
uv run python check.py OUT/examples.jsonl            # render every example as Tinker trains on it; token distribution and cost; exit 1 if one is over 65,536 tokens
uv run python train.py file_path=OUT/train.jsonl validation_file_path=OUT/validation.jsonl log_path=CHECKPOINT_DIR num_epochs=1   # needs TINKER_API_KEY
```

- `tokens.py` serves the exporter's token counts over stdin and stdout. TMLv0 frames each message on its own, so a prompt's tokens are an empty prompt's plus each message's; the exporter sums them, and `check.py` renders the whole example to check the sum.
- Examples train on the messages marked `trainable` (`TrainOnWhat.CUSTOMIZED`), rendered at thinking effort 0.9 unless `effort=` says otherwise; the effort is one system message, as the proxy sends it.
- `train.py` reads the JSONL with `json`: the cookbook's `FromConversationFileBuilder` loads through an Arrow table, which cannot hold messages whose content is a string in one and a list of parts in another.

Training preserves unit loss weights per target token (`reduction="none"`), rather than normalizing each example. Only assistant messages may be marked `trainable`. Oversized examples and examples with no trainable targets fail before training operations.

## Prepare the split

The exporter writes `OUT/examples.jsonl`, not `train.jsonl` or `validation.jsonl`. Prepare those files before the training command:

1. Group examples by `meta.run`. Select a held-out set of run IDs and save that list beside the dataset, outside the repository.
2. Write every example from a held-out run to `OUT/validation.jsonl` and all other examples to `OUT/train.jsonl`. Do not split individual examples at random: segments from the same run share prefixes.
3. For recipe comparisons, use the same held-out run IDs for each variant. Confirm that train and validation have disjoint `meta.run` values and that neither file is empty.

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

Run the offline checks with `uv run python -m unittest -v test_train`. They do not contact Tinker.
