# Liquid d1 Minecraft evaluation

Run on 2026-10-09 on an Apple M5 MacBook Air with 16 GB RAM. Only Python inference
ran on this host. The dataset has 168 cases, 144 action questions and 216 perception
questions. Each d1 model completed base, compact, explicit and base no-image runs.

| Model | Action base / compact / explicit | Perception base | No-image action / perception | Action base ECE / confidence | Base latency p50 / p95 / p99, ms |
|---|---|---|---|---|---|
| Clef-Flash | 0.410 / 0.549 / 0.424 | 0.926 | 0.208 / 0.472 | 0.164 / 0.516 | 1082 / 1221 / 1437 |
| OpenJev | 0.583 / 0.625 / 0.688 | 0.898 | 0.229 / 0.477 | 0.284 / 0.866 | 746 / 1079 / 1279 |
| d1-3B | 0.396 / 0.264 / 0.312 | 0.667 | 0.208 / 0.472 | 0.217 / 0.540 | 363 / 372 / 662 |
| d1-omni-600M | 0.194 / 0.201 / 0.201 | 0.481 | 0.229 / 0.477 | 0.555 / 0.744 | 107 / 138 / 582 |

The category-majority action baseline is 0.8125. It receives category IDs and fits
only train labels. None of these four models reaches it (hosted models run later do; see `DECISION_MODELS.md`). d1-3B is faster than Clef but weaker
on this dataset. Omni is near chance and shows little image benefit on perception.
Its no-image action accuracy exceeds its image accuracy. Neither result supports
using these models to steer Minecraft without more work.

## Measurement and memory

D1 timing surrounds `system_one` with MPS synchronization and excludes PNG decode,
model loading, normalization and result I/O. It includes upstream preprocessing.
Quantiles use the scorer's nearest-rank rule over all 168 base decisions, including
the first cold call. This is not a reproduction of Liquid's 384-pixel M5 Pro timing.
Screenshots use the existing eval resolution and upstream image processing.
OpenJev timing includes HTTP transport. Clef uses its existing local MLX timing.

| Model | Peak process RSS in full runs, GB | Maximum observed MPS driver allocation, GB | MPS allocated weights, GB |
|---|---|---|---|
| d1-3B | 0.781 | 7.325 | 6.265 |
| d1-omni-600M | 3.887 | 2.372 | 1.175 |

GB means decimal gigabytes. Process RSS comes from cumulative macOS `ru_maxrss`.
MPS figures are maximum post-call samples, not hardware high-water marks. Unified
memory accounting overlaps, so these columns must not be added. Separate initial
smokes peaked at 2.707 GB RSS for 3B and 5.528 GB RSS for omni during download/load.
The full runs reused cached weights. Earlier Clef and OpenJev results do not record
comparable process memory.

## Reproduce and provenance

`README.md` documents isolated `.venv-d1` setup and commands. The runtime used Python
3.12.15, transformers 5.19.0, torch 2.14.1, torchvision 0.29.1 and MPS. d1-3B used
bfloat16; omni used float16. Model SHA revisions and per-variant timing/memory are
in `results/d1_runtime.json`. Upstream lazy tokenizer/processor references are not
fully pinned by the top-level SHA. The adapter uses `trust_remote_code=True`.

Inputs come only from `visible_input()`, never labels or provenance. Both model
identities share `results/d1_eval.jsonl` with backend/variant/case resume keys.
All 1,344 rows were copied to the M4 and rescored alongside the earlier complete
Clef and OpenJev files so `scores.json` preserves them. ECE uses 10 equal-width
bins and acceptable-set correctness. The 84 single-answer actions have separate
ECE values in `scores.json`. The all-no underwater question inflates perception;
`recognition_nontrivial` excludes it. Action accuracy is not a closed-loop rollout.

No weights were deleted. The M5 had 786 GiB free after the runs. The isolated env
and both downloaded models were kept. All model processes exited.
