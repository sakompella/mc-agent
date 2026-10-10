# Logs

The owner keeps every log, so any decision can be replayed, studied, used to improve the prompt, or used as training data. Nothing deletes a log by itself. `logs/` is gitignored and local.

## One directory per run

`logs/runs/<run-id>/`. The run id is `YYYYMMDD-HHMMSS-<scene>-<label>` in local time (for example `20261010-101500-gold-0-async`). The agent writes its files (`../agent-ts/README.md`, "Run directory"), and `liveeval` writes the evaluator's.

| File | Written by | Holds |
|---|---|---|
| `manifest.json` | agent | Git commit and dirty flag, sha256 of each prompt file, model and request fields, limits, objective, label, `context` (scene family, seed and digest from `liveeval`), start, end, outcome, steps, size, and the check of the store export. |
| `steps.jsonl` | agent | One line per decision. The keys `liveeval` reads, plus the step, the parsed action and `parse_error`, thinking tokens and summary, `stop_reason`, `request_id`, the frame file and hash, the owner messages with their arrival times, and the phase times (`see`, `ask`, `act`, `send`, `wait`, `report`, and the frame's age at the request and at the send). |
| `calls.jsonl` | agent | One line per model call, failed and replaced ones too. The request body (the image is its file name, sha256 and size), the whole response with every content block, usage and response headers, the error with status and body, and the latency. |
| `frames/` | agent | The exact PNG the model saw, named `<frame-id>-<sha12>.png`, once per content. |
| `events.jsonl`, `bridge_stats.jsonl` | agent | Start, resume, steering, end. The bridge's `/stats` every 10 s. |
| `store.jsonl`, `frames/store-*.png` | agent | The agent's SQLite store as text, written when the episode ends (below). |
| `server.jsonl` | `liveeval` | The lamo-telemetry events of the run. Evaluator data only. |
| `positions.jsonl` | `liveeval` | The RCON position samples and the lava entry times. |
| `result.json` | `liveeval` | The full result row. |
| `agent.stderr.log` | `liveeval` | What the agent printed to stderr. |

Privileged data (positions, telemetry, the scene) is in the evaluator's files and in the manifest `context`. It never reaches a model request. A request in `calls.jsonl` is what the model was sent and nothing else. `restoreRequest` (`agent-ts/src/runlog.ts`) rebuilds the exact body from a line and the frame file, so a call can be sent again byte for byte.

## The index

`logs/runs/index.jsonl` has one line per run, keyed by `run_id`. It holds times, harness, label, model and thinking, prompt, objective, outcome, steps, scene family and seed, git commit and dirty flag, bytes, a `result` summary (reached, time, lava entries, deaths, latency) once `liveeval` has scored the run, and `archived` once the run is packed. The agent appends its line when a run ends. `liveeval` replaces it with the result on it (`tools/runlog.py`, `reindex`). The old logs are in it too (below).

## The store is working state

The agent's SQLite store is for `--resume`, not a log. When an episode ends with `reached`, `time` or `steps`, the agent exports the store into the run directory (`store.jsonl`: one line per row of every table with the table name and id, and base64 images as files under `frames/`), rebuilds every row from those files, compares each with the database byte for byte, and only then deletes the `.sqlite`. The check goes in `manifest.json` (`store_export`). If it fails, the store stays. A stopped or killed run keeps its store, so `--resume` works. `--resume <store> --abandon` exports and deletes it, `--keep-store` skips all of this.

## Retention

`python tools/logs_archive.py pack` (by hand or from cron) packs each finished run older than 7 days (`--days`) into `logs/runs/<run-id>.tar.zst`, at zstd level 19 with long-distance matching. It reads the archive back and compares the sha256 of every file with the original before it removes the directory, and it puts `archived` on the index line. It never touches a run that is running, interrupted, stopped, or whose store was not exported. A second run changes nothing. `--dry-run` lists what it would do, `--keep-originals` keeps the directories.

`python tools/logs_archive.py extract <run-id>` brings a run back and leaves a `.extracted` marker. After `--days` more days `pack` removes the extracted copy if it still matches the archive.

PNG frames are stored as they are. Nothing re-encodes an image. Text compresses 7 to 9 times, frames 1.0 times (see "Sizes").

## The old logs

- `tools/logs_backfill.py` (removed after it ran; it's at tag `harnesses-final`) turned every old SQLite store (`logs/agent-ts`, `logs/agent-ts-blocking`) into `logs/runs/legacy-<dir>-<stamp>/` with `store.jsonl`, `frames/` and a manifest. Each store was checked twice (the TypeScript exporter byte for byte, a Python check against the database), and only then deleted. A store whose episode had no outcome yet was left alone.
- Its `logs` command indexed the step logs and result files in `logs/agent/` (kind `steps` and `results`). Those files stay where they are, unchanged.

## Sizes

Measured on 2026-10-10 with a real 90 s run through the real endpoint and bridge (`20261010-010837-live-proof`). The mac-b-vm VM was unreachable, so the client sat on a "Connection Lost" screen and no scene was built. The request, the response and the frames are real. The scoring files (`server.jsonl`, `positions.jsonl`, `result.json`) are not in this run.

| | Total | Per step (31 steps) |
|---|---|---|
| Whole run directory | 8.08 MB | 261 kB |
| `frames/` (33 PNGs, 110 to 255 kB each) | 7.77 MB | 250 kB |
| `calls.jsonl` | 170 kB | 5.5 kB |
| `steps.jsonl` | 36 kB | 1.2 kB |
| `store.jsonl` (the episode store, once) | 101 kB | 3.3 kB |
| `bridge_stats.jsonl`, `events.jsonl`, `manifest.json` | 10 kB | 0.3 kB |

Frames are 96% of a run. Plan on 6 to 12 MB for a 90 s run at 20 to 40 steps. A run that `liveeval` scores adds `positions.jsonl` (about 450 samples) and `server.jsonl`.

Packed (`tools/logs_archive.py`, level 19, long mode):

| | Before | After | Ratio |
|---|---|---|---|
| This run, text (JSON and JSONL) | 316 kB | 36 kB | 8.8 |
| This run, frames (PNG) | 7.77 MB | 7.73 MB | 1.00 |
| 85 legacy runs from old stores, text | 5.03 MB | 0.74 MB | 6.8 |
| 85 legacy runs, frames | 127.1 MB | 124.6 MB | 1.02 |

The PNGs are already compressed, and the archive does not change them, so they take the same space packed. Their size is the cost of keeping the exact frame the model saw. A lossless PNG optimizer might save some, but it would change the file hash that `calls.jsonl` records, so it is not done.

## Tests

`(cd tools && python -m unittest discover -s . -p "test_*.py")` for the index, the archive and the migration. `agent-ts` has the recorder, the export and the process tests (`bun test`).
