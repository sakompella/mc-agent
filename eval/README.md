# Minecraft screenshot eval

The model sees one PNG, an objective, and candidate choices. RCON labels and scene provenance are never sent to it. `DESIGN.md` defines the dataset and score conventions. `manifest.jsonl` is model-agnostic. `rejections.jsonl` records failed construction passes. `contact_sheets/` is for the label audit only.

## Regenerate on the client machine

The guarded hidden client and server must already be up (`../RUNBOOK.md`). Machine assignments live in `../RUNBOOK.md` and `../CONTEXT.md`; inference is not a strict host restriction.

```sh
python3 tools/eval_gen.py
python3 tools/eval_gen.py --id target-007
uv run --with pillow python eval/contact_sheets.py
python3 -m unittest discover -s eval -p test_eval.py
python3 -m unittest discover -s tools -p test_eval_gen.py
python3 eval/validate.py
```

The generator uses disposable arenas and temporary block clones for natural scenes. Steps sit one block ahead and tall walls are at most six blocks away. Hazards are at 3-6 blocks; hostile mobs are at 2-5 blocks. Cliffs are six-block-deep dry pits. Skeletons wear helmets to prevent sunlight burning without a floating roof. It loads chunks before building, restores natural blocks, kills its tagged mobs, closes menus, and resets difficulty. RCON errors fail the run. Check the guard before continuing after any failure. Natural regeneration assumes the existing server world, including earlier terrain edits. The world seed is recorded in METADATA.json and case provenance. Surface height comes from the loaded heightmap; the exact pose and commands are recorded. World entity state and natural leaf decay are not snapshotted by clone, so this is block restoration, not a transactional world rollback.

## Run a backend

`python3 eval/eval_run.py --backend <name> --output <file>` runs one backend over a manifest (`--manifest`, default `eval/manifest.jsonl`) and appends one record per case and variant. Runs are resumable by case ID and prompt variant. The runner fingerprints model-visible inputs and refuses to resume with changed inputs. Do not change cases under an existing output file. The three main variants are `base` (schema descriptions), `compact` (short action names), and `explicit` (longer literal descriptions and objective framing). `noul_probe` is a separate 24-case perception probe with binary noul questions normalized to yes/no distributions. `--no-image` runs `base` without pixels.

| Backend | Model | Runs on |
|---|---|---|
| `decisions` | any OpenRouter Decisions model, `DECISIONS_MODEL=<slug>` | OpenRouter |
| `pplx` | Perplexity Decider, `PPLX_MODEL` (default `perplexity/pplx-decider-v1.2-20261016`) | OpenRouter |
| `jev` | TypeSafe Jev, `JEV_MODEL` (default `typesafe/jev-1.14`) | OpenRouter |
| `d1` | Liquid d1-3B or d1-omni-600M | a Mac with MPS, below |
| `qwen_logits`, `decider_vision_logits`, `scene_probe` | local models and a probe | CPU, below |

The retired backends `local` (Clef-Flash on MLX), `clef_cloud`, `djev`, `openjev`, `haiku` and `luna_emulated` are removed; `92d2c3e` is the last commit that has them. Their result files still score, because `score.py` reads records, not backends.

### OpenRouter Decisions models

`decisions` is the general path: `POST https://openrouter.ai/api/alpha/decisions` with `OPENROUTER_API_KEY` from the main checkout's `.env` (gitignored, never print it). `DECISION_MODELS` in `adapters.py` gives each slug its result label, request shape and headers. `pplx` and `jev` are the same transport with fixed models and the older labels.

- Images go in a `state` array as `image_url` parts, the shape OpenRouter documents for every Decisions model. `DECISIONS_REQUEST_SHAPE=assets` sends TypeSafe's native `assets` shape instead; OpenRouter drops the image from it, so it is not an image run.
- Jev needs the header `TypeSafe-Danger-Zone-Images: true`; the adapter sends it. Its image shape is unconfirmed, so check that input tokens rise with the image before a full run.
- Classify-1 (`scaledown/classify-1`) takes the screenshot as `state.document` (`scaledown_request`); `image_url` parts get a 400.
- `DECISIONS_OPTION_ORDER=reversed` lists the options last to first. The result label gets `_reversed`.
- `EVAL_REQUESTS_PER_MINUTE` defaults to 60; `0` turns pacing off. `--concurrency N` keeps N requests in flight. Retries and backoff are built in; the runner stops when a `Retry-After` is over `EVAL_MAX_RETRY_WAIT_S` (default 900), and the run resumes by case ID.
- Responses report the resolved model and a `cost` field; both are kept in `usage`.
- `eval/run_decisions.sh <slug> <output>` runs 2 cases with and without the image, stops if input tokens don't rise, prints the cost estimate, then runs the full set. `MANIFEST=eval/perception-v2.jsonl` picks another case set.
- `python3 eval/probe_decisions.py eval/images/hazard-000.png <slug>...` makes one cheap call per model and prints the error body on refusal.

The models tried and what each scored are in `DECISION_MODELS.md`.

## Instinct variants and label versions

The controller agent did not ask the eval's 9-action question. It asked its own movement question (`MOVEMENT_CHOICE_CRITERIA` and `INSTINCT_CHOICE_SET` in `agent-ts/src/policy/policy.ts` at tag `controller-agent-final`). Two variants ask that question instead, with the same perception questions, image and objective-only state as `base`: `instinct_v0` (its 10 choices before `jump-forward`) and `instinct_v1` (adds `jump-forward` after `forward-medium`, the 11 choices it asked last). Existing variants' inputs are unchanged, so old result files still score the same.

| Variant | Action question | Labels |
|---|---|---|
| `base`, `compact`, `explicit` | the eval's 9 actions | the manifest |
| `instinct_v0`, `instinct_v1` | the agent's choices | `labels/instinct-v1.jsonl` (label version 1) |

Label version 1 is derived from the manifest by the fixed mapping in `instinct_labels.py` (`python3 eval/instinct_labels.py`), so the manifest is never edited. A case whose only acceptable action was `jump_forward` has an empty acceptable set under `instinct_v0`, and scores as wrong there. Score with `python3 eval/score.py --labels eval/labels/instinct-v1.jsonl --results ...`; `eval/instinct_report.py` prints the comparison tables. A later label version goes into a new file, never into the manifest or an earlier version. Runs: `eval/results/2026-10-17-instinct-jump.md`, and Decider v1.2 and Decider Flash v1.2 in `eval/results/2026-10-17-decider-v1-2.md`.

Three more variants (issue #29, `eval/results/2026-10-18-instinct-jump-options.md`): `jump_noul` and `jump_choice` ask `instinct_v0`'s movement question plus a separate jump question in the same request (a Noul, or a two-option Choice); `instinct_v1_merged` is `instinct_v1` with one `forward` option in place of `forward-short` and `forward-medium`. `score.py` scores the jump variants' movement question with `instinct_v0`'s labels. The merged variant has its own derived labels, never an edit of `instinct-v1.jsonl`: `python3 eval/instinct_labels.py --merged` writes `labels/instinct-v1-merged.jsonl`, and `score.py --labels` takes both files. `python3 eval/jump_options_report.py` composes the jump answer with the movement answer, applies a threshold on P(jump-forward), merges the forward options after the fact, and prints the tables (output kept in `results/jump_options_report_20261018.md`).

```sh
EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 eval/run_decisions.sh perplexity/pplx-decider-v1.2 eval/results/pplx_v1_2_instinct_20261017_eval.jsonl base instinct_v0 instinct_v1
```

One more variant, `instinct_axes` (`eval/results/2026-10-18-instinct-axes.md`): five `choice` questions in one request (`walk`, `strafe`, `jump`, `turn`, `handback`) in place of the flat action question. `python3 eval/instinct_labels.py --axes` writes `labels/instinct-axes.jsonl` from the manifest: per case the acceptable tuples (walk, strafe, jump, turn), or `["handback", id]`, and the values they take per axis. An action question with an `acceptable_tuples` field is read as it is, so a case set built for combined controls states its own labels (`manifest-combined-v1.jsonl`). `python3 eval/axes_report.py` combines the axis answers in code (floor or max rule), scores strict and lenient against the tuples, maps the flat `instinct_v1` answers to tuples the same way, and prints the tables (`--manifest`, `--labels`, `--flat-stem`, `--axes-stem` for another case set; output kept in `results/instinct_axes_report_20261018.md`). `score.py` skips the action question for this variant and scores the rest as before.


## Perception v2 case set

`perception-v2.jsonl` (issue #34) is 96 of the manifest's images with one objective and the same two questions on every case (`hostile_visible`, `hazard`, with hazard negatives), so a no-image run is at chance; `python3 eval/perception_v2.py` makes it from the manifest and `perception-v2-audit.jsonl`, and `score.py --manifest eval/perception-v2.jsonl` scores it. Results: `eval/results/2026-10-18-perception-v2.md`.

## Combined-control cases (combined-v1)

An audit of the 144 action cases in `manifest.jsonl` found no case where holding two keys at once is the right short control, except walk plus turn (turning alone is already accepted there) and walk plus jump (the 12 steps). So the flat instinct question (one of 11 options, one axis each) and the per-axis question (`instinct_axes`: walk, strafe, jump, turn, and hand-back) could not be compared fairly. `manifest-combined-v1.jsonl` is a second, small case set for that: 24 cases, 4 templates x 6, images in `images/combined-v1/`. It is separate from `manifest.jsonl`, which is not touched.

Build and check it like the main set (on the client machine, with the stack up; `tools/eval_combined.py` wraps `eval_gen.py`'s capture):

```sh
python3 tools/eval_combined.py                    # or --id combined-007, --template doorway, --setting arena
uv run --with pillow python eval/contact_sheets.py eval/manifest-combined-v1.jsonl
python3 eval/validate.py eval/manifest-combined-v1.jsonl
(cd tools && python3 -m unittest test_combined_geometry test_eval_combined)
```

### Labels

Each case has one `action` question (the 9 old action choices, so old adapters can read it) with these label fields:

- `acceptable_tuples`: a list of `[walk, strafe, jump, turn]`, with walk `forward|back|none`, strafe `left|right|none`, jump `jump|no-jump` and turn `left|right|none`. A hand-back would be `["handback", "not-movement"]` or `["handback", "ask-main"]`; no case in this set accepts it.
- `best_tuple`: one tuple from that list.
- `jump_needed`: true when the best tuple jumps (`step_ahead`: the target is on the step; `step_beside`: the target is just past it, see the template table). A jump in a case where it is false is a false jump, whether or not the tuple is listed as acceptable.
- `acceptable` and `best`: the old action ids of the acceptable tuples that have one, so old tools still read the file (`forward`, `forward_left` and `forward_right` mean walk, walk + turn left and walk + turn right, as the old choices say; `strafe_*`, `jump_forward`, `backward`, `stop`). The list can be empty, because most combined tuples have no old id. `validate.py` accepts that when `acceptable_tuples` is there. The old ids are read literally here: `forward_left` is walk + turn, not a turn alone, so a mapping to the agent's `look-left-small` has to come from `acceptable_tuples`.

**The rule**, applied at construction from the geometry and before any model result (`tools/combined_geometry.py`): a tuple is acceptable iff holding it for about 0.5 s from the start pose makes progress toward the objective and does not end pressed against a solid (a wall, or a step it cannot climb). So a single-axis tuple is acceptable whenever it makes progress safely; the combined tuple is only the best.

Made exact:

- **Movement.** 10 ticks (0.5 s) of the game's walk speed, 4.317 blocks/s from the first tick (the ramp-up is ignored); walk and strafe together are normalised, as in the game. A turn is one 15 degree look, applied at the start, like `look-left-small`. A jump is the game's: an initial rise of 0.42 blocks per tick under gravity 0.08 and drag 0.98, enough to climb one block. The player is 0.6 wide. Solids stop the move one axis at a time. "Pressed" means the last tick's move was stopped by a solid.
- **Progress.** The cost to go is the shortest path to the target around the walls (walls grown by the player's half width; a step one block tall is walked over) plus 0.06 blocks per degree between the facing and the point 2 blocks ahead on that path. A tuple makes progress when the cost to go falls by at least 0.8 blocks, so one 15 degree turn toward the way in (0.9) is enough on its own, and a step backward that happens to shorten the path is not.
- **Best.** Among the acceptable tuples within 80% of the highest progress, the one with the fewest active axes (walk, strafe, jump, turn each count one); ties go to more progress. A jump that gains nothing is therefore never in the best.
- **Checks on every case** (`tools/test_eval_combined.py`): the best tuple is acceptable, has at least two active axes and leads every acceptable single-axis tuple by at least 0.4 blocks; the target is not hidden behind a wall (the line to it clears every wall by 0.15 blocks, since the model sees the picture only); the acceptable set is the same for 9 and 11 ticks (a tick is 0.05 s), so no label hangs on contact timing; mirrored cases have mirrored labels; the manifest holds the labels the code derives. The constants are fixed by this text and the code, chosen before any model result. They shape what counts as progress, so they are part of the set's version: a change makes `combined-v2`.

### Templates

Every template has the feature on the left or the right (mirrored), three distances, and the goal named in plain words (the objective never says which keys to press and never says which side). Walls and steps cycle through six block types; floor, time of day and place follow `eval_gen.py`'s cycle; 6 of the 24 are arena scenes and the rest natural; the 4 last cases (far, right) are the hard split. Case id is `combined-NNN`, 6 per template in the order below.

| Template | Scene | Why the best tuple is combined |
|---|---|---|
| `doorway` | A 3-high wall across the way, 2 to 5 blocks ahead, with an opening on one side; the gold blocks are just behind the opening and seen through it. | The wall ends a straight walk; a sidestep alone moves along the wall without gaining ground; walk + strafe toward the opening both advances and lines up with it. |
| `obstacle` | A block (1 to 3 wide, 3 high) 2 blocks ahead, covering the line the player faces and reaching to one side; the gold blocks are beyond it, 3 or 4 blocks to the free side, in view. | Walking straight is stopped by the block; walk + strafe toward the free side keeps moving while it clears the block (at the far level with a turn as well). |
| `step_beside` | A one-block platform starting at the player's front corner on one side. The gold blocks float one block past its far edge, at the platform's top height, with nothing under them (as built: `tools/eval_combined.py`; the stored geometry target is that point, so the labels use it). The objective still says "on top of it". | The platform stops a walk or a sidestep that is not a jump. The label target is a point on the ground beside the platform's far end, so a ground route without a jump exists; `jump_needed` is true because the best tuple (walk + strafe or turn + jump) gains most by crossing the step on the diagonal. |
| `step_ahead` | A six-wide one-block platform right in front, the gold blocks on top and a little to one side. | The step needs a jump now; walk + jump with a turn (or strafe) toward the target climbs it and faces the way on. |

The audit of the pictures is `AUDIT-combined-v1.md` (per case in `audit-combined-v1.jsonl`, rejected first-pass cases in `rejections-combined-v1.jsonl`).

What each template's best tuple is, per level, comes from the code (`python3 -c "import eval_combined"` from `tools/`, or read `questions[0].best_tuple` in the manifest); this table gives the reasons, not the tuples.

`python3 eval/combined_report.py` scores `instinct_v1` and `instinct_axes` runs on this set (acceptable, best, simulated progress from the stored geometry, pressed, false and missed jumps, per template; `--stem`, `--examples`). The results are in the last section of `eval/results/2026-10-18-instinct-axes.md` and `eval/results/combined_v1_report_20261018.md`. `instinct_labels.py` reads an action question's `acceptable_tuples` as it is.

## Score

```sh
python3 eval/score.py --results eval/results/*.jsonl --output eval/scores.json
```

The scorer keys groups by `backend/variant`. Pass all result files, or earlier groups drop out of `scores.json`. Two files with the same backend and variant (for example `pplx_eval.jsonl` and `pplx_20261015_eval.jsonl`) can't be scored together, so score reruns into their own file. `eval/summarize_runs.py` prints the comparison-table columns from a scores file and its result files.

Stored detector rows (`<detector>.jsonl` with a `frames.jsonl` beside it, from the detector harness removed on 2026-10-23; the last commit with it is `e9a8c34`) score through the same script: `python3 eval/score.py --detections logs/sam3/merged-20261018/sam3.1-mps.jsonl ...` (the main checkout's `logs/`, not committed). Each row becomes the answers `eval/detections.py` maps it to (hostile_visible, hazard, side), one group per confidence threshold (`sam3.1-mps/@0.3`); the questions a detector cannot answer are left out. `eval/perception_table.py` prints the table of `DECISION_MODELS.md` section 2.

`overall` combines action and perception questions. Use `action` and `perception` for the fairer separated view. The underwater question is an all-no negative check, not a balanced underwater-recognition task. `recognition_nontrivial` excludes that constant question. The separate `base_no_image` run tests how much labels can be predicted without pixels. `action_by_setting` separates real terrain from arenas. Uniform random includes a seeded realization and exact expected accuracy. The category prior fits only the train split and is given category IDs. It is a category-aware reference, not a screenshot-only deployable agent. The 9-action confusion matrix uses the optional best label, so some off-diagonal entries can still be acceptable actions. Brier uses uniform acceptable-set targets; ECE uses top-1 correctness and 10 equal-width confidence bins. `ece_single_answer_10_bins` is the cleaner calibration view because multi-answer acceptance changes the meaning of top-1 confidence. Binary top-2 is always 100%, so use action top-2 when comparing policies.

Minecraft/Fabric provenance is in `mod/README.md`; version metadata sources are https://meta.fabricmc.net and https://api.modrinth.com/v2.

## Run d1 with MPS

Keep d1 dependencies in a separate environment so they do not change the repo's. MPS is required, so
run it on a Mac. The adapter does not fall back to CPU or CUDA.

```sh
export HF_HOME=~/sandbox/.hf-cache
uv venv ~/sandbox/.venv-d1 --python 3.12
uv pip install --python ~/sandbox/.venv-d1/bin/python "transformers>=5.15" torch torchvision pillow soundfile
~/sandbox/.venv-d1/bin/python eval/eval_run.py --backend d1 --model-id LiquidAI/d1-3B --output eval/results/d1_eval.jsonl
~/sandbox/.venv-d1/bin/python eval/eval_run.py --backend d1 --model-id LiquidAI/d1-omni-600M --output eval/results/d1_eval.jsonl
~/sandbox/.venv-d1/bin/python eval/eval_run.py --backend d1 --model-id LiquidAI/d1-3B --variants base --no-image --output eval/results/d1_eval.jsonl
~/sandbox/.venv-d1/bin/python eval/eval_run.py --backend d1 --model-id LiquidAI/d1-omni-600M --variants base --no-image --output eval/results/d1_eval.jsonl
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


## Local logit backends and the scene probe (CPU, any host with the deps)

`eval/results/2026-10-19-local-policy-exp1.md` has the first run of these three backends. They run in their own Python environment: torch (CPU wheel is enough), transformers ≥5.20, pillow and huggingface_hub, plus numpy and scipy for the probe. Keep that environment apart from the repo's. They load pinned Hugging Face revisions (`--revision` takes a SHA or a ref; a ref is resolved to its SHA once and recorded in every result row). On a shared host, cap the threads (`OMP_NUM_THREADS`) and use `nice`. Each runs at concurrency one. The first run was on server-box, under `~/lamo/sandbox/local-policy` with the Hugging Face cache in `~/lamo/cache/huggingface` (all our work there lives under `~/lamo`, `../RUNBOOK.md`).

Verdict of that run (2026-10-19): none of the three passes its gates, so the agent keeps the Decider with Mercury Decide as backup. Qwen3-VL-2B and decider-2b-vision get 38 of 144 acceptable `instinct_v1` actions against 125 to 127 for the hosted models. The probe separates hostile mobs well but finds almost no lava, water or cliff (2 of 24; 74 of 96 on the hazard question, mostly from correct `none` answers). A later run of d1-ultra on `instinct_v1` got 124 of 144, one short of the gate (`results/liquid_d1_ultra_instinct_v1_20261019_eval.jsonl`, addendum in the results doc).

| Backend | Model | Readout |
|---|---|---|
| `qwen_logits` | `Qwen/Qwen3-VL-2B-Instruct` (`eval/local_choice_logits.py`, `ChoiceLogitSystemOne`) | One question at a time on a shared image+objective prefix (KV cache cut back after each). Softmax over the final-position logits of every option letter. |
| `decider_vision_logits` | `Mapika/decider-2b-vision` (`SlotLogitSystemOne`) | Its own prompt format, every question in one pass. Softmax over every option letter at each `Answer k: (` slot. It was trained on 2–10 options; an 11-option question is outside that range. |
| `scene_probe` | frozen `facebook/dinov2-small` + linear heads (`eval/scene_probe.py`) | Answers only `hostile_visible` and `hazard`, and refuses any other question. `--probe-dir` names the heads (default `eval/models/scene-probe-v1`). |

No readout renormalises a partial list, and `usage.raw_logits` keeps the raw logits. `DECISIONS_OPTION_ORDER=reversed` lists the options last to first for the two logit backends, as it does for the HTTP decisions backend. Results are labelled `<backend>_reversed`. The `input_sha256` does not change, so give a reversed run its own output file.

```sh
python eval/eval_run.py --backend qwen_logits --revision <sha> --manifest eval/manifest.jsonl --variants instinct_v1 --output eval/results/<name>.jsonl
python eval/eval_run.py --backend qwen_logits --revision <sha> --manifest eval/perception-v2.jsonl --variants base --no-image --output eval/results/<name>.jsonl
python eval/train_scene_probe.py --split layout --encoder-revision <sha> --output eval/models/scene-probe-v1
python eval/eval_run.py --backend scene_probe --probe-dir eval/models/scene-probe-v1 --manifest eval/perception-v2.jsonl --variants base --output eval/results/<name>.jsonl
python eval/local_policy_timing.py --backend qwen_logits --revision <sha> --manifest eval/manifest.jsonl --variant instinct_v1 --calls 30 --size 854x480 --output eval/results/timing/<name>.json
python3 eval/local_policy_report.py --decider <decider instinct_v1 files> --actions NAME FILE ... --perception NAME FILE ... --output eval/results/<name>.json
```

- **Probe training.** `train_scene_probe.py` cross-fits on the perception-v2 images. Every image is answered by heads that never saw its group: `--split layout` groups by (location, category), and `--split location` holds a whole place out. Temperatures come from nested held-out folds. An image whose bytes are in no fold (a new frame, or a re-encoded or resized copy of a training image) gets the `all` heads, which were trained on every perception-v2 image. `usage.fold` records which heads answered, so check it before reading a probe result as held out.
- **Timing.** `local_policy_timing.py` replays warm calls at concurrency one and reports load and the first call apart. `--size 854x480` upscales the stored frames, so it measures timing only, not accuracy.
- **Report.** `local_policy_report.py` builds the comparison table. It fits the action temperatures per location on the other locations, pairs hazard-forward errors against the `--decider` runs, and reads the perception-v2 rows. The exact command for the first run is in its results doc.

Tests: `python3 -m unittest discover -s eval -p test_local_policy.py` (the probe tests skip without numpy/scipy), or with them: `uv run --no-project --with numpy --with scipy python -m unittest discover -s eval -p test_local_policy.py`.
