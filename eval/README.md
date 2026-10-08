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

## Score on the M4

```sh
python3 eval/score.py --results eval/results/minecraft_eval.jsonl
```

`overall` combines action and perception questions. Use `action` and `perception` for the fairer separated view. The underwater question is an all-no negative check, not a balanced underwater-recognition task. `recognition_nontrivial` excludes that constant question. The separate `base_no_image` run tests how much labels can be predicted without pixels. `action_by_setting` separates real terrain from arenas. Uniform random includes a seeded realization and exact expected accuracy. The category prior fits only the train split and is given category IDs. It is a category-aware reference, not a screenshot-only deployable agent. The 9-action confusion matrix uses the optional best label, so some off-diagonal entries can still be acceptable actions. Brier uses uniform acceptable-set targets; ECE uses top-1 correctness and 10 equal-width confidence bins. `ece_single_answer_10_bins` is the cleaner calibration view because multi-answer acceptance changes the meaning of top-1 confidence. Binary top-2 is always 100%, so use action top-2 when comparing policies.

## HTTP backends

`eval_run.py --backend clef_cloud` requires `CF_ACCOUNT_ID` and `CF_API_TOKEN`. Optional `CF_CLEF_MODEL` defaults to `@cf/cloudflare/clef-flash`. Use a different results file for the larger `@cf/cloudflare/clef` model. `--backend djev` requires `DJEV_BASE_URL`; `DJEV_API_KEY` and `DJEV_MODEL` are optional for your own server. The shared adapter posts to `/v1/systemone` for DJev and the Workers AI account URL for Clef. `EVAL_REQUESTS_PER_MINUTE` defaults to 20 for Clef cloud and 60 for DJev. HTTP retry/backoff and resumability are built in. No API has been called without credentials.

Sources checked 2026-10-07: DJev server https://raw.githubusercontent.com/mmastrac/djev/main/structured_server.py (request parsing and `jev_answer` inspected directly); Cloudflare https://developers.cloudflare.com/workers-ai/models/clef-flash/ and https://blog.cloudflare.com/clef-decision-models/ (see `_research/decision_models.md`, direct docs fetch returned 403). The Cloudflare envelope still needs one credentialed live smoke test. Local runtime revision is pinned by `minecraft_control/clef_runtime.py` on the M5. Minecraft/Fabric provenance is in `bridge/README.md`; version metadata sources are https://meta.fabricmc.net and https://api.modrinth.com/v2.
