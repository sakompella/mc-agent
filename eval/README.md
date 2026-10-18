# Minecraft screenshot eval

The model sees one PNG, an objective, and candidate choices. RCON labels and scene provenance are never sent to it. `DESIGN.md` defines the dataset and score conventions. `manifest.jsonl` is model-agnostic. `rejections.jsonl` records failed construction passes. `contact_sheets/` is for the label audit only.

## Regenerate on the M4

The guarded hidden client and server must already be up. Never launch Minecraft on the M5.

```sh
python3 tools/eval_gen.py
python3 tools/eval_gen.py --id target-007
uv run --with pillow python eval/contact_sheets.py
python3 -m unittest discover -s eval -p test_eval.py
python3 -m unittest discover -s tools -p test_eval_gen.py
python3 eval/validate.py
```

The generator uses disposable arenas and temporary block clones for natural scenes. Steps sit one block ahead and tall walls are at most six blocks away. Hazards are at 3-6 blocks; hostile mobs are at 2-5 blocks. Cliffs are six-block-deep dry pits. Skeletons wear helmets to prevent sunlight burning without a floating roof. It loads chunks before building, restores natural blocks, kills its tagged mobs, closes menus, and resets difficulty. RCON errors fail the run. Check the guard before continuing after any failure. Natural regeneration assumes the existing server world, including earlier terrain edits. The world seed is recorded in METADATA.json and case provenance. Surface height comes from the loaded heightmap; the exact pose and commands are recorded. World entity state and natural leaf decay are not snapshotted by clone, so this is block restoration, not a transactional world rollback.

## Run local Clef on the M5 only

Copy this directory into `~/sandbox/clef-minecraft-bench/eval`. Use that repo's environment. No Minecraft files or Java processes belong there.

```sh
cd ~/sandbox/clef-minecraft-bench
export PATH=/opt/homebrew/bin:$PATH HF_HOME="$PWD/.hf-cache"
uv run python eval/eval_run.py --backend local --output results/minecraft_eval.jsonl
uv run python eval/eval_run.py --backend local --variants noul_probe --output results/minecraft_eval.jsonl
uv run python eval/eval_run.py --backend local --variants base --no-image --output results/minecraft_eval.jsonl
```

Runs are resumable by case ID and prompt variant. The runner fingerprints model-visible inputs and refuses to resume with changed inputs. Do not change cases under an existing output file. The three main variants are `base` (schema descriptions), `compact` (short action names), and `explicit` (longer literal descriptions and objective framing). `noul_probe` is a separate 24-case perception probe with binary noul questions normalized to yes/no distributions.

## Instinct variants and label versions

The agent does not ask the eval's 9-action question. It asks its own movement question (`agent-ts/src/policy/classifier.ts`). Two variants ask that question instead, with the same perception questions, image and objective-only state as `base`: `instinct_v0` (the agent's 10 choices as on main) and `instinct_v1` (adds `jump-forward` after `forward-medium`). Existing variants' inputs are unchanged, so old result files still score the same.

| Variant | Action question | Labels |
|---|---|---|
| `base`, `compact`, `explicit` | the eval's 9 actions | the manifest |
| `instinct_v0`, `instinct_v1` | the agent's choices | `labels/instinct-v1.jsonl` (label version 1) |

Label version 1 is derived from the manifest by the fixed mapping in `instinct_labels.py` (`python3 eval/instinct_labels.py`), so the manifest is never edited. A case whose only acceptable action was `jump_forward` has an empty acceptable set under `instinct_v0`, and scores as wrong there. Score with `python3 eval/score.py --labels eval/labels/instinct-v1.jsonl --results ...`; `eval/instinct_report.py` prints the comparison tables. A later label version goes into a new file, never into the manifest or an earlier version. Runs: `eval/results/2026-10-17-instinct-jump.md`, and Decider v1.2 and Decider Flash v1.2 in `eval/results/2026-10-17-decider-v1-2.md`.

Three more variants (issue #29, `eval/results/2026-10-18-instinct-jump-options.md`): `jump_noul` and `jump_choice` ask `instinct_v0`'s movement question plus a separate jump question in the same request (a Noul, or a two-option Choice); `instinct_v1_merged` is `instinct_v1` with one `forward` option in place of `forward-short` and `forward-medium`. `score.py` scores the jump variants' movement question with `instinct_v0`'s labels. The merged variant has its own derived labels, never an edit of `instinct-v1.jsonl`: `python3 eval/instinct_labels.py --merged` writes `labels/instinct-v1-merged.jsonl`, and `score.py --labels` takes both files. `python3 eval/jump_options_report.py` composes the jump answer with the movement answer, applies a threshold on P(jump-forward), merges the forward options after the fact, and prints the tables (output kept in `results/jump_options_report_20261018.md`).

```sh
EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 eval/run_decisions.sh perplexity/pplx-decider-v1.2 eval/results/pplx_v1_2_instinct_20261017_eval.jsonl base instinct_v0 instinct_v1
```

One more variant, `instinct_axes` (`eval/results/2026-10-18-instinct-axes.md`): five `choice` questions in one request (`walk`, `strafe`, `jump`, `turn`, `handback`) in place of the flat action question. `python3 eval/instinct_labels.py --axes` writes `labels/instinct-axes.jsonl` from the manifest: per case the acceptable tuples (walk, strafe, jump, turn), or `["handback", id]`, and the values they take per axis. A case row with an `acceptable_tuples` field is read as it is, so a case set built for combined controls states its own labels. `python3 eval/axes_report.py` combines the axis answers in code (floor or max rule), scores strict and lenient against the tuples, maps the flat `instinct_v1` answers to tuples the same way, and prints the tables (`--manifest`, `--labels`, `--flat-stem`, `--axes-stem` for another case set; output kept in `results/instinct_axes_report_20261018.md`). `score.py` skips the action question for this variant and scores the rest as before.


## Perception v2 case set

`perception-v2.jsonl` (issue #34) is 96 of the manifest's images with one objective and the same two questions on every case (`hostile_visible`, `hazard`, with hazard negatives), so a no-image run is at chance; `python3 eval/perception_v2.py` makes it from the manifest and `perception-v2-audit.jsonl`, and `score.py --manifest eval/perception-v2.jsonl` scores it. Results: `eval/results/2026-10-18-perception-v2.md`.

## Score on the M4

```sh
python3 eval/score.py --results eval/results/minecraft_eval.jsonl
```

Stored detector rows (`perception/*_baseline`, `<detector>.jsonl` with a `frames.jsonl` beside it) score through the same script: `python3 eval/score.py --detections logs/sam3/merged-20261018/sam3.1-mps.jsonl ...` (the main checkout's `logs/`, not committed). Each row becomes the answers `eval/detections.py` maps it to (hostile_visible, hazard, side), one group per confidence threshold (`sam3.1-mps/@0.3`); the questions a detector cannot answer are left out. `eval/perception_table.py` prints the table of `DECISION_MODELS.md` section 2.

`overall` combines action and perception questions. Use `action` and `perception` for the fairer separated view. The underwater question is an all-no negative check, not a balanced underwater-recognition task. `recognition_nontrivial` excludes that constant question. The separate `base_no_image` run tests how much labels can be predicted without pixels. `action_by_setting` separates real terrain from arenas. Uniform random includes a seeded realization and exact expected accuracy. The category prior fits only the train split and is given category IDs. It is a category-aware reference, not a screenshot-only deployable agent. The 9-action confusion matrix uses the optional best label, so some off-diagonal entries can still be acceptable actions. Brier uses uniform acceptable-set targets; ECE uses top-1 correctness and 10 equal-width confidence bins. `ece_single_answer_10_bins` is the cleaner calibration view because multi-answer acceptance changes the meaning of top-1 confidence. Binary top-2 is always 100%, so use action top-2 when comparing policies.

## HTTP backends

`eval_run.py --backend clef_cloud` requires `CF_ACCOUNT_ID` and `CF_API_TOKEN`. Optional `CF_CLEF_MODEL` defaults to `@cf/cloudflare/clef-flash`. Use a different results file for the larger `@cf/cloudflare/clef` model. `--backend djev` requires `DJEV_BASE_URL`; `DJEV_API_KEY` and `DJEV_MODEL` are optional for your own server. The shared adapter posts to `/v1/systemone` for DJev and the Workers AI account URL for Clef. `EVAL_REQUESTS_PER_MINUTE` defaults to 20 for Clef cloud and 60 for DJev. HTTP retry/backoff and resumability are built in. Live runs of `@cf/cloudflare/clef-flash` and `@cf/cloudflare/clef` are in `results/clef_cloud_*`; the result label is `clef_cloud_flash` or `clef_cloud_27b` by model, and `--no-image` is allowed. Token and cost summary: `results/clef_cloud_usage.json`. Set `CF_TOKEN_FILE` to the Cloudflare CLI config to reread an expired OAuth token on 401.

Sources checked 2026-10-07: DJev server https://raw.githubusercontent.com/mmastrac/djev/main/structured_server.py (request parsing and `jev_answer` inspected directly); Cloudflare https://developers.cloudflare.com/workers-ai/models/clef-flash/ and https://blog.cloudflare.com/clef-decision-models/ (see `_research/decision_models.md`, direct docs fetch returned 403). The Cloudflare envelope still needs one credentialed live smoke test. Local runtime revision is pinned by `minecraft_control/clef_runtime.py` on the M5. Minecraft/Fabric provenance is in `bridge/README.md`; version metadata sources are https://meta.fabricmc.net and https://api.modrinth.com/v2.

## Run d1 on the M5 only

Use the same `~/sandbox/clef-minecraft-bench` checkout as local Clef. Keep d1 dependencies in a
separate environment so they do not change Clef's environment. MPS is required. The adapter does not
fall back to CPU or CUDA.

```sh
cd ~/sandbox/clef-minecraft-bench
export PATH=/opt/homebrew/bin:$PATH HF_HOME="$PWD/.hf-cache"
uv venv .venv-d1 --python 3.12
uv pip install --python .venv-d1/bin/python "transformers>=5.15" torch torchvision pillow soundfile
.venv-d1/bin/python eval/eval_run.py --backend d1 --model-id LiquidAI/d1-3B --output results/d1_eval.jsonl
.venv-d1/bin/python eval/eval_run.py --backend d1 --model-id LiquidAI/d1-omni-600M --output results/d1_eval.jsonl
.venv-d1/bin/python eval/eval_run.py --backend d1 --model-id LiquidAI/d1-3B --variants base --no-image --output results/d1_eval.jsonl
.venv-d1/bin/python eval/eval_run.py --backend d1 --model-id LiquidAI/d1-omni-600M --variants base --no-image --output results/d1_eval.jsonl
```

`d1-3B` uses bfloat16. `d1-omni-600M` uses float16, as its model card recommends. Both load with
`trust_remote_code=True`. Review the repository code before running it. `--revision` accepts a
commit SHA or a Hugging Face ref. `--model-revision` is an alias. Without it, the adapter resolves
`main` to a SHA before loading. Each result records `model_repo` and the pinned `model_revision`. To
reproduce the top-level model load, pass its recorded SHA with `--revision`. Upstream remote code
can load tokenizer, processor, or other dependencies from separate repository refs. The recorded
top-level SHA does not pin those lazy loads, so full dependency reproducibility is not guaranteed.

The combined `d1_eval.jsonl` resumes by backend, prompt variant, and case ID. Backend names are
`d1-3b` and `d1-omni-600m`. One model's results do not skip the other model's cases. Changed inputs
or a changed revision for the same model require a new output file. The other backends retain their
existing resume behavior. Run one writer at a time.

`latency_s` measures `system_one` under `torch.inference_mode()`, with MPS synchronization before
and after the call. It excludes model loading and PNG decode but includes model preprocessing.
No-image runs pass `images=None`. `usage` retains the model's token counts and adds
`process_peak_rss_bytes`, `mps_allocated_bytes`, and `mps_driver_bytes`. RSS is the cumulative
process peak from `resource.ru_maxrss`, measured in bytes on macOS. The MPS counters are current
allocated and driver memory after each call, not peaks.

Model cards read directly for this adapter are [d1-3B](https://huggingface.co/LiquidAI/d1-3B) and
[d1-omni-600M](https://huggingface.co/LiquidAI/d1-omni-600M). The mock tests run without torch,
transformers, model downloads, or an MPS device.
