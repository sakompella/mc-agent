# training

Inkling's side of distillation, in Tinker's own Python (ADR-0046): token counts, the render check and supervised fine-tuning through Tinker. The examples come from `bun tools/src/distill-export.ts` (`RUNBOOK.md`, "Training data for Inkling"). Datasets and checkpoints stay outside the repository.

```sh
uv sync                                              # once: tinker and tinker-cookbook, pinned in pyproject.toml
uv run python check.py OUT/examples.jsonl            # render every example as Tinker trains on it; token distribution and cost; exit 1 if one is over 65,536 tokens
uv run python train.py file_path=OUT/examples.jsonl log_path=CHECKPOINT_DIR num_epochs=1   # train a LoRA on it (needs TINKER_API_KEY)
```

- `tokens.py` serves the exporter's token counts over stdin and stdout. TMLv0 frames each message on its own, so a prompt's tokens are an empty prompt's plus each message's; the exporter sums them, and `check.py` renders the whole example to check the sum.
- Examples train on the messages marked `trainable` (`TrainOnWhat.CUSTOMIZED`), rendered at thinking effort 0.9 unless `effort=` says otherwise; the effort is one system message, as the proxy sends it.
- `train.py` reads the JSONL with `json`: the cookbook's `FromConversationFileBuilder` loads through an Arrow table, which cannot hold messages whose content is a string in one and a list of parts in another.

Training preserves unit loss weights per target token (`reduction="none"`), rather than normalizing each example. The learning-rate default is unchanged; account for this loss scale when tuning it. Oversized examples fail before datum construction.
