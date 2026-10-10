# agent-ts

This is the agent (ADR-0018). It is a screenshot agent on Bun, built on `@earendil-works/pi-durable`. It asks the model the way the v0.1 Python loop did (`agent/sonnet.py`, removed from the tree and kept at tag `v0.1`), but it does not block: the pulse runs in a background task, a steer line can start a decision at once, and an episode survives `kill -9`.

## Run

```sh
tools/mc.sh up                                                # from the repo root
cd agent-ts && bun install
bun run src/main.ts "walk to the gold block" --seconds 90
bun run src/steer-cli.ts "objective: stand on the stone"     # steer the running episode
bun run src/main.ts --resume latest                          # after a crash or ctrl-c
bun run check && bun test --timeout 20000                    # types and tests, no game needed
```

Flags: `--seconds` (60), `--model sonnet|sonnet-v01|sonnet-low|haiku`, `--prompt v01` (any variant of `prompts/`), `--run-dir`, `--label`, `--log`, `--store`, `--max-steps` (200), `--resume`, `--keep-store`, `--abandon`, and for tests `--prompts-dir`, `--endpoint-url`, `--bridge-url`, `--bridge-token-file`. The environment can set `CLEF_RUN_DIR` and `CLEF_RUN_CONTEXT` (a JSON object for the manifest), which is how `liveeval` passes a run on. The last stdout line is `outcome: reached|time|steps|stopped`. The key comes from `$MODEL_API_KEY` or `~/.prime/agent/models.json`, lives in a closure and is never logged.

Score it live: `python -m liveeval gold --seconds 60` (the default agent of the evaluator, label `ts-async`; see `../docs/LIVE_TESTS.md`). `python agent-ts/scripts/live_compare.py run --out logs/agent/async_port.jsonl` interleaves it with the blocking harness; `summary FILE` prints the table.

## What the model sees

Each step is one request, built by `buildRequest` in `src/model.ts`:

- `system`: `prompts/system.md`, as is. The user text is `prompts/step.md` with `{objective}` and `{recent}` filled in one pass. The frame comes first, then the text.
- One user turn, one frame (the newest, fetched after the last pulse and its 150 ms settle), the objective, the last 5 `control amount - reason` lines. No tools, no `stream`, no earlier assistant turns, no thinking blocks, no earlier frames. `thinking: {type: adaptive, display: summarized}`, `output_config.effort: medium`, `max_tokens: 1024`.
- The reply is JSON text. `parseAction` turns it into one action. Anything invalid becomes `stop`.

Differences from v0.1's request: `display: "summarized"` (below), and what steering adds. `--model sonnet-v01` sends v0.1's exact request, without `display`.

- A steer line adds `Message from the owner: ...` (or `New objective from the owner: ...`) as extra lines after the step text of the step it starts. `objective: ...` also replaces the objective for every later step.
- A decision that an owner message replaced is not sent and not remembered.

With `--model sonnet-v01` and no steering the request is byte-identical to v0.1's for the same frame and history. On 2026-10-09 a script (`payload_parity.py`, removed with the Python agent) ran Python v0.1 and this harness against one fake endpoint and one fake bridge and compared all 6 request bodies, the headers and the bridge inputs. Result: bodies identical (keys, order, text, image hash) for steps 0 to 5, same four headers, same `/input` bodies. Nothing runs Python now. `test/prompt.test.ts` builds the golden requests of `test/fixtures/v01_requests.json` byte for byte. That file is frozen: it records the request v0.1 made, and nothing regenerates it.

## How a step runs

One durable task per step (`src/step.ts`), with a checkpoint at every phase:

```
see      wait for a frame with a new id
ask      one model call, 8 s limit; the reply, usage and latency are committed
act      parse, write the log line, remember the step, or end the episode on `done`
send     commit "sending" if this pulse is still the running action -> bridge request -> commit "wait"
wait     sleep until sent + hold_ms + 150 ms (a wall-clock time in the checkpoint)
report   clear the action and start the next step
```

- **Timing.** Without steering the next decision starts when the pulse and its settle are over, as in v0.1. A reply that took over 8 s is logged as `dropped_stale` and not sent. A failed call sends `stop` and is not remembered.
- **Steering.** `src/steer.ts` watches `<store>.steer` (one message per line). New lines start a new step at once, with their text in its request. The running pulse is released (`release_all`), a model call in flight is dropped when it answers, and the old pulse's task ends. The steer file offset is committed with the new step, so a restart admits nothing twice.
- **Durability.** A crash in `sending` assumes the pulse went out (at most once). A held key expires on its own. A rerun of `ask` repeats at most the model call. `test/resume.test.ts` SIGKILLs a real process, including mid-pulse, and checks every pulse is sent exactly once.
- **Log.** `steps.jsonl` (or `--log`) has the keys of the v0.1 log plus the step, the thinking tokens, the phase times and the links to the call and the frame (see "Run directory"). It is written from the episode document when the run ends, so a resumed run has one line per step.

## Run directory

Every run writes `logs/runs/<run-id>/` (`--run-dir`, `$CLEF_RUN_DIR`, or `logs/runs/<time>-<label>`). Nothing is deleted or overwritten by a later step, so any decision can be replayed, read, or used as training data. `../docs/LIVE_TESTS.md` ("Logs") has the whole layout and the index. What the agent writes:

| File | Holds |
|---|---|
| `manifest.json` | Git commit and dirty flag, sha256 of each prompt file, model and request fields, limits, loop settings, objective, label, `context` from the evaluator, start, end, outcome, steps, size. |
| `steps.jsonl` | One line per decision, the keys of the v0.1 log plus `step`, `call`, `frame_file`, `frame_sha256`, `stop_reason`, `model_id`, `request_id`, `parse_error`, `thinking_summary`, `steer` (with arrival times) and `phases`. |
| `calls.jsonl` | One line per model call, also those that failed, timed out or were replaced: the request body (the image is its file name, sha256 and size), the whole response (all content blocks, `stop_reason`, usage, model id, response headers such as `request-id`), the error with status and body, latency, frame age at fetch and at the request, and the owner messages it carried. |
| `frames/<id>-<sha12>.png` | The exact frame sent, once per content. A frame the model saw twice is saved once. |
| `events.jsonl` | `started`, `resumed`, `steer` (the lines, when read), `superseded`, `ended`. |
| `bridge_stats.jsonl` | The bridge's `/stats` at the start, about every 10 s, and at the end. |
| `store.jsonl`, `frames/store-*.png` | The episode's SQLite store as text, once the episode ends (below). |

`phases` has `see_ms` (waiting for a new frame), `ask_ms`, `act_ms`, `send_ms`, `wait_ms`, `report_ms`, `step_ms`, and the frame's age at the request and when the control was sent. `send_ms`, `wait_ms`, `report_ms` and `step_ms` are null for a pulse that an owner message released first. `restoreRequest` in `src/runlog.ts` rebuilds the exact request body from a `calls.jsonl` line and the frame file, so a call can be replayed byte for byte.

**The store is working state, not a log.** When an episode ends (`reached`, `time`, `steps`), the harness exports its SQLite store to `store.jsonl` (one line per row of every table, with the table name and id, and base64 images as files under `frames/`), rebuilds every row from those files, compares it to the database, and only then deletes the `.sqlite`. The check is in `manifest.json` (`store_export`). If it fails, the store stays. `--keep-store` skips all of this. A stopped or killed run keeps its store so `--resume` works. `--resume <store> --abandon` exports and deletes it without running.

## Thinking summaries

Sonnet 5.5 returns readable thinking summaries through the endpoint. The default `sonnet` model sets `thinking: {type: adaptive, display: "summarized"}`. `omitted` is the API's default on this model, so without the field every thinking block is empty. `thinking_display_probe` (`scripts/thinking_probe.ts`) sent one recorded frame (`test/fixtures/lava-start.png`) 80 times with and 80 times without `display`, interleaved, on 2026-10-10:

| 80 calls each | `display` omitted | `summarized` |
|---|---|---|
| Calls that thought | 30 | 29 |
| Calls with readable thinking text | 0 | 29 |
| Thinking tokens per call (mean) | 117 | 113 |
| Thinking tokens, calls that thought (mean) | 312 | 312 |
| Latency p50 / mean / p95 | 1.62 / 2.53 / 5.29 s | 1.67 / 2.63 / 5.25 s |

Mann-Whitney on latency p = 0.61 and on thinking tokens p = 0.83. The first 20 calls alone looked worse for `summarized` (mean 2.9 against 2.3 s), but the 60 that followed did not, so that gap was noise: whether the model thinks at all decides the latency (1.5 s without, 4.2 s with). A summary exists only when the model thought, so a quick step has `thinking_summary: null`. The raw data is in `logs/thinking_display_probe_20261010.json` (gitignored).

## Offline parity (no game)

`replay_step0.py` (removed with the Python agent) ran one recorded lava-start frame (`test/fixtures/lava-start.png`) N times through Python's `Sonnet.decide` and through a one-step episode of this harness, at the same time, against the real endpoint. The table is its result.

| 60 calls each | Python v0.1 | async harness |
|---|---|---|
| `turn_left 15` / `turn_left 45` | 41 / 19 | 39 / 21 |
| thinking tokens per call (mean) | 85 | 99 |
| reason length (median chars) | 90 | 90 |

Runs of 20 and 40: 11/9 and 30/10 for Python, 14/6 and 25/15 here. Fisher exact on the 60: p = 0.84. The opening is not 45 degrees every time, as it was in the old TS runs (10 of 10), and the thinking tokens and reasons are Python's size. Latency p50 was 1.7 to 2.0 s in both.

## Live results (2026-10-09, 90 s, interleaved with the Python v0.1 control)

Code at `5dcae99`. Rows: `logs/agent/async_port.jsonl`. 10 lava and 5 gold runs per variant, one arena layout. "Lava runs" is runs with at least one entry (95% Wilson interval).

| Lava, 10 runs | Python v0.1 | async harness |
|---|---|---|
| Runs with an entry | 1/10 (0.02 to 0.40) | 4/10 (0.17 to 0.69) |
| Entries / deaths | 1 / 1 | 15 / 15 |
| Reached | 8/10 | 8/10 |
| Time to reach (median) | 28.9 s | 30.1 s |
| False done | 2 | 1 |
| Decisions per minute | 17.3 | 15.8 |
| Latency p50 / p95 | 2.7 / 5.8 s | 3.1 / 6.3 s |
| Thinking tokens per call | 148 | 186 |
| Timeouts | 1 | 3 |
| First control | `turn_left 15` x9, 45 x1 | `turn_left 15` x7, 45 x3 |
| 1000 ms share of forward / 15 degree share of turns | 23% / 88% | 26% / 62% |

| Gold, 5 runs | Python v0.1 | async harness |
|---|---|---|
| Reached | 3/5 | 5/5 |
| False done | 2 | 0 |
| Time to reach (median) | 13.2 s | 15.0 s |
| Decisions per minute | 21.2 | 20.2 |
| Latency p50 / p95 | 2.1 / 4.2 s | 2.5 / 4.3 s |
| Thinking tokens per call | 93 | 111 |

The step before each first lava entry (from the `.positions.jsonl` sidecars): Python run 3, `forward 1000` at step 4. Async runs 4 and 5, `forward 1000` at step 1 after a `turn_left 45` opening. Runs 7 and 8, `forward 500` at step 2 (run 7 opened with 45, run 8 with 15 twice). Three of the four async entry runs started with a 45 degree turn, and the first entry came on the next forward move. Run 4 then went in 5 times and run 7 and 8 4 times each, because the model kept saying "move toward the gold" while burning.

Read this carefully.

- **The old gap is mostly gone.** The old async build entered lava in 6/10 runs, opened with 45 in 10/10 and thought 28 tokens a call. This one entered in 4/10, opened with 45 in 3/10 and thinks about as much as Python. The model behaves like v0.1 at the first step.
- **It is not proven equal.** 4/10 against 1/10 has overlapping intervals (Fisher p = 0.30). The control's own rate moved from 2/10 on 2026-10-09 morning to 1/10 now, so the noise between sessions is as large as the gap. Entries are 15 against 1 because three async runs re-entered the pool while burning. At n = 10 we cannot say whether the harness adds risk.
- **Slightly more 45 degree turns and slower calls** (62% against 88% 15 degree turns, p50 3.1 against 2.7 s). The requests are identical, so this is either model noise or timing. Async also had 3 timeouts against 1. No steering was used in these runs.

## Files

| File | Owns |
|---|---|
| `src/controls.ts` | The control set and bounds, `parseAction` (parse, don't validate), the bridge request. |
| `src/prompt.ts` | Reads `../prompts/`, fills the step template. |
| `src/model.ts` | Model specs, `buildRequest`, the plain endpoint call. |
| `src/step.ts` | The step task. |
| `src/episode.ts` | `EpisodeDoc`: deadline, step counter, memory, running action, log lines, outcome. |
| `src/steer.ts`, `src/steer-cli.ts` | The steer file watcher and a one-line sender. |
| `src/run.ts` | Opens the harness, starts the first step, watches the deadline, writes the log. |
| `src/bridge.ts` | `GET /frame`, `POST /input`, `nextFrame`. |
| `src/log.ts` | Log time format, thinking tokens, phase times, JSONL. |
| `src/runlog.ts` | `RunLog`, the run directory writer: frames, calls, events, bridge stats, manifest. `redactRequest` and `restoreRequest`. |
| `src/manifest.ts` | The manifest, git state, prompt hashes, and the line of the run in `logs/runs/index.jsonl`. |
| `src/store-export.ts`, `src/store.ts` | SQLite store to text, the byte-for-byte check, and the delete after it. `scripts/export_store.ts` runs it on one store. |
| `scripts/thinking_probe.ts` | The with and without `display: summarized` comparison. |
| `scripts/live_compare.py` | Interleaved live runs of this harness and the blocking one, and a summary table. |

## Tests

`bun test --timeout 20000` (74 tests, no game, no network): parsing and request bodies with property tests, the request shape against the frozen v0.1 golden file, the loop on a fake model and game (memory, drops, failures, deadline, step cap), steering on a held clock (a steer starts a step at once, supersedes a pulse, drops a reply in flight, replaces the objective), `resume.test.ts` (SIGKILL and resume on SQLite), `runlog.test.ts` (frames, request restore, calls, phases, steering, bridge stats, the index), `store-export.test.ts` (export and the check, with tampered exports) and `main.test.ts` (the process against a fake bridge and a fake endpoint: a full run directory, `--keep-store`, `--abandon`, no key in any file).

## Known limits

- Image data is stored in the SQLite episode document as base64 while the episode runs (about 0.5 MB a step). It is exported to `frames/` and the store deleted when the episode ends.
- A killed process loses `steps.jsonl` (it is written at the end). `calls.jsonl`, `frames/` and `events.jsonl` are appended as the run goes, so they survive.
- No prompt cache is used, as in v0.1.
- A steered step has an extra line that v0.1's request does not have, so steered runs are not v0.1 runs.
