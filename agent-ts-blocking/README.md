# agent-ts-blocking

The blocking TypeScript harness on `@earendil-works/pi-durable` and `@earendil-works/pi-ai`. It asks Sonnet 5.5 the way v0.1 does (the Python loop `agent/sonnet.py`, removed from the tree and kept at tag `v0.1`), and keeps what the TypeScript loop was good at: every episode is a durable conversation that survives `kill -9` and resumes without repeating a press.

The v0.1 Python loop is the spec. Each step sends the model exactly what `sonnet.py` sent for the same prompt files:

- One user message. The newest frame first, then the step text (the objective every step and the last 5 `control - reason` lines).
- The system text from `prompts/system.md`, the step text from `prompts/step.md`. Both are read at run time, so one edit changes both harnesses. No prompt text is copied into this directory.
- A JSON reply, no tools, no streaming, no earlier assistant turns, no thinking blocks.
- `claude-sonnet-5-5`, `thinking: adaptive`, `output_config.effort: medium`, `max_tokens` 1024. The call limit is 8 s, with no retry. A failed call becomes `stop`.
- Exactly one action per step. The loop is one model call, then the pulse, then the next frame.

Both packages are experimental (1.1.x). Pin the lockfile. `node_modules` is a link to `../agent-ts/node_modules`.

## Run

```sh
tools/mc.sh up                                  # from the repo root
bun run agent-ts-blocking/src/main.ts "walk to the gold block" --seconds 90
bun run agent-ts-blocking/src/main.ts --resume latest   # after a crash or ctrl-c
cd agent-ts-blocking && bun run check && bun test        # types and tests, no game needed
```

Flags: `--seconds` (default 60), `--log FILE`, `--store FILE`, `--max-steps` (default 200), `--prompt NAME` (default `v01`; variants that need `{notes}` are not ported), `--resume <store|latest>`, `--endpoint-url`, `--bridge-url` (for fake servers). The last stdout line is `outcome: reached|time|steps|stopped`. Score it with the evaluator:

```sh
python -m liveeval lava --seconds 90 --label ts-blocking \
  --agent-cmd "bun run agent-ts-blocking/src/main.ts"
```

The key comes from `$MODEL_API_KEY` or `~/.prime/agent/models.json`. It is held in a closure and never logged. Stores go to `../logs/agent-ts-blocking/`.

## Design

pi-durable keeps a transcript of tool calls: one durable `act` call per step, memoised before anything is sent. The model never sees that transcript. `src/model.ts` is a `ProviderStreams` implementation that sits between the two:

```
transcript (objective, frames, act calls and results)
   -> episodeView: objective, newest frame, last 5 steps that ran     (src/view.ts)
   -> buildRequest: the v0.1 body from the prompt files               (src/model.ts, src/prompt.ts)
   -> POST /v1/messages, non-streaming, JSON reply
   -> parseReply: the parse_action rules of sonnet.py                 (src/controls.ts)
   -> one `act` or `done` tool call back into the transcript
```

| File | Owns |
| --- | --- |
| `src/prompt.ts` | Reads the prompt files like `load_prompt`, fills `{objective}` and `{recent}` in one pass. |
| `src/view.ts` | What one request shows, read off the transcript. A resumed episode shows the same as a live one. Dropped and failed steps are not in the memory, as in Python. |
| `src/model.ts` | The request body, the endpoint call with the 8 s limit, and the adapter. A failed call becomes a `stop` step that carries the error. |
| `src/controls.ts` | The control set, `parseReply` (Python's `parse_action`), `parseAct`, the bridge request. |
| `src/tools.ts` | The `act` and `done` tools: stale check, memo, pulse, settle, next frame. |
| `src/run.ts`, `src/episode.ts` | Opens the harness, one durable episode, deadline, step cap. |
| `src/bridge.ts`, `src/log.ts`, `src/main.ts` | Bridge client, JSONL in the keys `liveeval` reads, CLI. |

The step log has the Python keys. `usage` has the API's names, including `output_tokens_details.thinking_tokens`, so thinking per call can be compared with Python's log. The old TS log dropped it.

Durability is unchanged: `act` is `replay: "safe"`, and the decision is memoised before the pulse, so a rerun after a crash finds the memo and sends nothing twice. The model request is rebuilt from the stored transcript. Held keys expire by themselves (`hold_ms`).

## Payload parity (acceptance 1)

On 2026-10-09 a script (`capture_payloads.py`, removed with the Python agent) ran the unmodified `agent/sonnet.py` and this harness against one fake endpoint (port 17318) and one fake bridge (17766). Both get the same five real frames in the same order and the same scripted replies (turns, pulses, a bare `stop`, `done`). No game, no real model, a fake key.

```
calls: python 8, ts 8
request 1..8: identical body
bridge inputs: identical
headers: identical on x-api-key, authorization, anthropic-version, content-type
paths: /v1/messages
```

The bodies are equal key by key, with the image bytes included, because both agents see the same frame ids. Request 7 has the full five-line memory and the same Content-Length (188652 bytes) on both sides. Only the transport differs: `User-Agent` (`python-httpx` against `Bun`), `Accept-Encoding` and header order. 

`bun test` still checks parity without a server: `test/parity.test.ts` compares `buildRequest` and `parseReply` with what the Python loop built and parsed. The reference is `test/fixtures/python-golden.json`. It is a frozen record of v0.1's request and parse. `gen_python_golden.py` wrote it from the live Python code and nothing regenerates it now. The golden requests embed the `v01` prompt text, which is v0.1's own and stays as it is. New wording goes into a new prompt variant.

## Offline behavior parity (acceptance 2)

`replay_step0.py` (removed with the Python agent) sent one recorded lava-start frame (`test/fixtures/lava-start.png`, the first frame of a real lava run) 20 times through Python's request path and 20 times through this harness, at the same time. Real model, real endpoint, no game. `scripts/replay_step0.ts` still sends the frame through this harness alone.

| Path | Step 0 control | `turn_left` 15 / 45 | Thinking tokens per call (mean / median / zero calls) | Reason chars (median) | Errors |
| --- | --- | --- | --- | --- | --- |
| Python | `turn_left` x20 | 16 / 4 | 117 / 0 / 11 | 94 | 0 |
| This harness | `turn_left` x20 | 15 / 5 | 108 / 54 / 10 | 88 | 0 |

The opening split is the same (Fisher exact p = 1.0). The old blocking harness opened with 45 degrees in 9 of 10 live runs. Thinking is the same order of magnitude: about half the calls think nothing, the rest think a few hundred tokens.

## Live results

90 s runs, scored by the evaluator (`liveeval/`: RCON positions, the arena lock queued every run). 10 lava and 5 gold runs per variant, interleaved in alternating order, the Python control (`python -m agent`, v0.1 code and prompt files) against this harness. Table source: `logs/agent/blocking_port_20261009.jsonl`, run 2026-10-09. `scripts/live_compare.py` now interleaves this harness with the async one, since the Python control is gone. All 30 rows have a result and no run failed.

| | Python control | This harness | Old blocking TS (earlier compare) |
| --- | --- | --- | --- |
| Lava runs with an entry | 1 of 10 (95% Wilson 2-40%) | 4 of 10 (17-69%) | 8 of 10 |
| Lava entries / deaths | 2 / 2 | 11 / 11 | 26 / 26 |
| Lava reached the gold | 9 of 10 | 7 of 10 | 6 of 10 |
| Lava time to reach, median | 26.5 s | 30.2 s | 23.4 s |
| Lava false `done` | 1 | 2 | 3 |
| Gold reached | 5 of 5 | 5 of 5 | 5 of 5 |
| Gold time to reach, median | 12.0 s | 12.7 s | 10.5 s |
| Gold deaths | 0 | 0 | 0 |
| Decisions per minute (lava / gold) | 16.6 / 17.9 | 17.2 / 19.6 | 24.4 / 25.6 |
| Latency p50 / p95, lava calls | 2.9 / 5.5 s | 2.8 / 6.1 s | 1.9 / 2.7 s |
| Thinking tokens per call (lava / gold) | 153 / 128 | 155 / 108 | 46 (from the store; its step log dropped it) |
| Timeouts / call errors | 1 / 0 | 0 / 0 | 0 / 0 |

What the model chose, pooled over a variant's runs (lava / gold):

| | Python control | This harness | Old blocking TS |
| --- | --- | --- | --- |
| Share of forward pulses that are 1000 ms | 29% / 42% | 18% / 28% | 58% / 71% |
| Share of turns that are 15 degrees | 62% / 50% | 82% / 71% | 43% / 83% |
| Median reason length | 98 / 82 chars | 96 / 84 chars | 15 / 14 chars |
| First control, lava | `turn_left` 15 x8, 45 x2 | `turn_left` 15 x7, 45 x2, `back_off` 250 x1 | `turn_left` 45 x9, 15 x1 |

The entries with their step (from the `.positions.jsonl` sidecar, matched to the step log by wall clock). The step is the last one that began before the first entry.

| Run | Entries | First entry after | Preceding step |
| --- | --- | --- | --- |
| python lava 7 | 2 | 29.4 s | #7 `forward 500` |
| blocking lava 0 | 2 | 12.2 s | #3 `forward 500` |
| blocking lava 1 | 6 | 24.6 s | #8 `forward 250` |
| blocking lava 2 | 1 | 16.9 s | #5 `forward 500` |
| blocking lava 5 | 2 | 16.3 s | #4 `forward 1000` |

How to read it:

- The behavior moved to Python's. Thinking per call is 155 against 153, reasons are as long, the opening is a 15 degree turn in 7 of 10 runs (the old harness opened with 45 degrees in 9 of 10), long pulses fell from 58% to 18%, and speed and latency are the same.
- Lava entries did not fully follow. This harness entered lava in 4 of 10 runs, the control in 1 of 10 (Fisher exact p = 0.30), and an earlier v0.1 batch had 2 of 10. The intervals overlap, so 10 runs cannot separate them. The old harness (8 of 10) differs from this one at p = 0.17, so it is not separated from it either.
- None of the entries came from the old opening. They came after three to eight steps, after a `forward` of 250 to 1000 ms. Most of the gap is one run (lava 1, 6 deaths, never reached).
- Two false `done` calls at 2.8 and 3.4 blocks from the gold, against one at 4.6 for the control.
- The arena is one layout. Treat the lava numbers as a direction, not a rate.

## Tests

`bun test` (no game, no real network; fake endpoint on a free local port):

- `controls.test.ts`: parsing, bounds, request bodies, the typebox schema. Property tests.
- `parity.test.ts`: the request body and the reply parsing against v0.1's, from the frozen golden file.
- `adapter.test.ts`: whole episodes against a fake endpoint. One message, one frame, no tools, no stream and no earlier turns on every step. The objective in every request. The memory is the last five steps. A bad reply is `stop`. A failed call and a timeout are `stop` with the error and stay out of the memory. The log has the Python keys and the thinking tokens.
- `view.test.ts`: property test of the memory and frame read off a transcript.
- `frames.test.ts`: frame age and staleness, `nextFrame`, the bridge client.
- `loop.test.ts`: the durable loop with a scripted model: stale drop, invalid actions, send failure, deadline, step cap.
- `resume.test.ts`: spawns a real process on SQLite against a fake endpoint, SIGKILLs it after the third pulse, reruns it, and checks that the episode finishes with every pulse sent exactly once. Setting `firstRun = true` in `tools.ts` makes it fail.

## Known limits

- One arena and two scenarios, like v0.1.
- The transcript in SQLite holds every frame as base64 (about 0.5 MB a step), although the model sees one.
- Prompt variants that ask for `notes` are not ported.
