# Recovery notes

This directory is the old Clef setup: a Clef decision loop on the M5 that drove the player through the bridge. It is unused today, and the agent in `agent-ts/` does not touch it. It is kept until the user decides what to do with it (`../docs/KNOWN_ISSUES.md`). The local Clef-Flash backend of `eval/` runs from a copy of this code on the M5 (`../eval/README.md`), so check that before deleting anything. The notes below are history, as of 2026-10-08.

The old project was deleted. This tree was rebuilt on 2026-10-08 by replaying the file writes and
`str.replace` edits found in the original agent transcript (cells in order, up to the handoff).
Replay was programmatic: each top-level statement of each recorded Python cell ran in a sandbox
that only allowed writes to the new tree.

## Recovered as written (from the transcript)
- `pyproject.toml`, `.python-version`, `.gitignore` (changed: Minecraft lines dropped, `.bridge-token` added)
- `minecraft_control/`: `schema.py`, `clef_runtime.py` (with the later stage-timing edit), `metrics.py` (with the later `vm_stat` edit), `__init__.py`
- `smoke_test.py`, `single_decision.py` (with edit), `benchmark.py` (with the `_halt` edit), `eval_set.py`,
  `resolution.py`, `compare_representations.py`
- `results/raw/_download.py`

## Rewritten for the new M4 bridge (not from the transcript)
- `minecraft_control/live.py`: Bearer-token client for `/health`, `/frame`, `/input`; action map.
- `loop_test.py`: the old loop talked to the VM frame server. The new loop keeps the replay mode and the
  summary format idea, and adds per-stage timings and `--bridge`/`--act`.
- `run_loop.sh`

## Skipped on purpose
`minecraft_vm/`, `minecraft_headless/`, `m4/`, `_research/`, `prism/`, `minecraft/`, `results/raw/_world_setup.py` (RCON), uv binary in `.tools`.

## Not recovered / uncertain
- Eval set (`eval/cases.json`, 19 PNG frames). Images came from a subagent, not from the main transcript. See the note below.
- Old `results/*.json` and `loop_live.jsonl` are gone (numbers are only in SUMMARY.md).
- `bundled clef_mlx.py` is not in the repo. It comes from the model snapshot (rev 140bf7e...).
- `smoke_test.py` matches the recorded string exactly (1989 bytes).
- Any edit made by a shell heredoc or by hand (not in a Python cell) is lost. None were found.
- `eval_set.py` reads `eval/cases.json`, which does not exist here.
