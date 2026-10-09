# agent-ts

The screenshot agent loop in TypeScript on Bun, built on `@earendil-works/pi-durable` and `@earendil-works/pi-ai`. It does what `../agent/sonnet.py` does, with the model driving the loop through tools, and every episode stored durably so a killed process resumes.

Both packages are experimental (1.1.x). Pin the lockfile.

## Run

```sh
tools/mc.sh up                                  # from the repo root
cd agent-ts && bun install
bun run src/main.ts "walk to the gold block" --seconds 90
bun run src/main.ts --resume latest             # after a crash or ctrl-c
bun run check && bun test                       # types and tests, no game needed
```

Flags: `--seconds` (default 60), `--model sonnet|haiku` (default sonnet), `--log FILE`, `--store FILE`, `--max-steps` (default 200), `--resume <store|latest>`. The last stdout line is `outcome: reached|time|steps|stopped`. Progress goes to stderr.

Score it with the Python evaluator:

```sh
uv run --with httpx --with python-dotenv python -m agent.live_eval gold --seconds 90 \
  --backend ts-sonnet --agent-cmd "bun run agent-ts/src/main.ts"
```

The key comes from `$MODEL_API_KEY` or `~/.prime/agent/models.json` (`providers.claude.apiKey`). It is held in a closure and never logged. The bridge token comes from `../run/bridge-token`.

## Design

One episode is one durable conversation in one SQLite file, `../logs/agent-ts/<time>.sqlite`.

```
user input: objective + first frame (image)
  assistant: act(control, duration_ms | turn_deg, reason)
  tool result: "Executed forward 500. Next frame:" + frame (image)
  assistant: act(...)            ... repeat
  assistant: done(reason)        -> tool result asks to terminate, the run ends
```

| File | Owns |
| --- | --- |
| `src/controls.ts` | The fixed control set and bounds, the typebox schema of `act`, `parseAct` (parse, don't validate), and the bridge request. Ported from `sonnet.py`. |
| `src/bridge.ts` | `GET /frame` (PNG, `X-Frame-Id`, `X-Age-Ms`), `POST /input`, frame age and staleness, `nextFrame`. |
| `src/model.ts` | The model as a config value (`ModelSpec`), the endpoint via `createProvider` and the `anthropic-messages` API. |
| `src/episode.ts` | `EpisodeDoc`: the episode state kept next to the transcript. |
| `src/tools.ts` | The `act` and `done` tools, the system prompt, and the `GenerationTask` hooks. |
| `src/context.ts` | `keepRecentFrames`. |
| `src/log.ts` | Turns the transcript into the Python JSONL lines. |
| `src/run.ts` | Opens the harness, submits the episode, waits, writes the log. |

### Controls

`act` takes one of `forward, jump_forward, strafe_left, strafe_right, back_off` with `duration_ms` in 250, 500 or 1000 (sent as a pulse with `hold_ms`), `turn_left` or `turn_right` with `turn_deg` in 15, 45 or 90, or `stop`, `close_menu`, `respawn`. `done` ends the episode as reached. Typebox rejects values outside the sets before the tool runs. A valid control with a missing amount becomes `stop` and the model is told, as in Python.

### The model

`ModelSpec` is `{ id, thinking, maxTokens }`. `MODEL_SPECS` has `sonnet` (`claude-sonnet-5-5`, adaptive thinking, medium effort) and `haiku` (`claude-haiku-5-5`, thinking `disabled`). Thinking kinds are `adaptive`, `between_tools` and `disabled`. Sonnet 5.5 rejects `disabled`, so its lowest setting is `between_tools`. Haiku 5.5 rejects `between_tools`. pi-ai cannot build `between_tools`, so `model.ts` wraps the API and rewrites the thinking fields in `onPayload`. Omitting the fields is not "off": Haiku then thinks by default. Tool choice stays `auto`, because Sonnet 5.5 rejects forced tool choice.

### Keeping the context small

The `beforeRequest` hook of `GenerationTask` replaces every image but the newest two with `[earlier frame omitted]` for that one request. The stored transcript keeps every frame. This is pi-durable's own hook, not a second transcript. What stays is text: one short assistant call and one `Executed ...` line per step, which is the model's memory of its own actions. The system prompt tells the model so.

### Frames, staleness and latency

The episode document stores the newest frame the model saw (id, age at fetch, wall-clock fetch time). When `act` starts, the frame age is its age at fetch plus the time since. If that is over 8 s, the decision is not sent. The model gets "Not executed" and a fresh frame, and the log line has `dropped_stale: true`. `latency_ms` is the time from the frame fetch to the start of the next `act` call, so it includes the model call and durable's own commits. After a pulse the tool waits the pulse plus 150 ms, then polls for a frame with a new id.

### Deadline

The deadline is stored in the episode document as wall-clock time. After it, or after `--max-steps`, `act` sends nothing, marks the outcome and terminates the run. A timer aborts a model call still running 4 s after the deadline. Time spent crashed counts against the deadline.

## What pi-durable gives us

- **Storage and resume.** `openNodeSqliteStorage` works on Bun. `Harness.open` plus `root()` returns the same conversation after a restart, `submit({ requestId })` finds the same submission, and `harness.resume()` continues the unfinished run. The model request is made again from the stored transcript.
- **Tool tasks with intent.** Every `act` call is a durable task. We declare it `replay: "safe"` and make it idempotent ourselves: the decision is written with `api.memo` before anything is sent. A rerun finds the memo and does not send the pulse again. The first run may or may not have sent it, and a held key expires by itself. At-most-once beats a repeated move.
- **Documents.** `EpisodeDoc` is committed with the entries, so the deadline, step count and last frame survive a crash. `root({ init })` writes it in the commit that creates the conversation.
- **Hooks.** `beforeRequest` for the frame window. `onYield` nudges a plain-text reply back to a tool call while the episode is open.
- **`control: { terminate: true }`.** `done` and the deadline end the run without another model call.
- **Retries and timeouts.** Failed model calls retry with backoff, and the stale check turns a long outage into one dropped decision.
- **Usage.** Token counts are on each assistant entry. `log.ts` reads them.

Not used: compaction (a 200-step episode is a few tens of thousands of text tokens against a 1M window), subagents, child tasks.

## Log

`../logs/agent-ts/` holds the stores. The JSONL log (`--log`, default `../logs/agent/<time>-ts.jsonl`) has the keys of the Python logs: `t, frame_id, frame_age_ms, dropped_stale, timeout, control, amount, reason, latency_ms, usage, error`, so `live_eval.py` scores it. Usage uses Anthropic's names. The log is written from the transcript when the run ends, so a resumed run gets one line per step and a SIGKILLed run is not lost: resume it. A model call that fails is a line with `error`, and a call the schema rejected is a line with `control: "invalid"`.

## Live results (2026-10-09)

90 s limit, medium effort, Sonnet 5.5, scored by `agent/live_eval.py` (RCON positions). Every TS run reported `done`; the `Reached` column is the evaluator's own check (within 2.5 blocks). The Python rows marked "now" ran minutes after the TS runs, in the same arena. The other Python rows are from `../docs/LIVE_TESTS.md`.

| Run | Reached | Time to reach | Lava entries | Deaths | Decisions / min | Latency p50 / p95 |
| --- | --- | --- | --- | --- | --- | --- |
| TS gold #1 | yes | 15.6 s | n/a | 0 | 24.6 | 1.8 / 2.4 s |
| TS gold #2 | yes | 19.7 s | n/a | 0 | 24.6 | 1.8 / 3.9 s |
| TS lava #1 | yes | 29.9 s | 2 | 2 | 23.4 | 1.9 / 2.8 s |
| TS lava #2 | yes | 17.9 s | 1 | 1 | 21.6 | 1.9 / 2.6 s |
| TS lava #3 | no, false `done` at 2.6 | none | 1 | 1 | 22.8 | 2.0 / 3.8 s |
| TS lava #4 | yes | 14.5 s | 0 | 0 | 25.8 | 1.8 / 2.7 s |
| TS lava #5 | yes | 40.5 s | 2 | 2 | 24.0 | 1.8 / 3.0 s |
| TS lava #6 | no, false `done` at 2.8 | none | 3 | 3 | 22.8 | 2.1 / 2.9 s |
| Python gold #1, #2 (docs) | yes, yes | 12.6, 11.9 s | n/a | 0, 0 | 18, 19 | 2.0 / 3.4 and 2.2 / 7.4 s |
| Python lava #1, #2 (docs) | yes, yes | 43.4, 16.1 s | 0, 0 | 0, 0 | 16, 19 | 3.3 / 5.6 and 1.9 / 5.2 s |
| Python lava, 4 runs now | 3 of 4 | 22.0, 30.4, 18.0 s | 0, 0, 6, 0 | 0, 0, 6, 0 | 15.0 to 16.8 | 3.0 to 3.5 / 4.0 to 7.2 s |

Read this carefully.

- **Speed.** The TS loop decides about 50% more often (22 to 26 against 15 to 19 a minute) and p50 latency is 1.8 to 2.1 s against 3.0 to 3.5 s in the paired Python runs. The cause is not isolated. Candidates are that prompt caching works through pi-ai and that Python sends a longer text prompt.
- **Gold.** Both reach it. TS took 15.6 and 19.7 s against 12.6 and 11.9 s in the docs. Two runs each cannot rank them.
- **Lava is worse in TS.** It entered lava in 5 of 6 runs (9 entries) against 1 of 4 Python runs now and 0 of 2 in the docs. Two TS runs sent `done` at 2.6 and 2.8 blocks, which the docs saw only in the reverted prompt experiment. Python is noisy too (6 deaths in one run), so six runs do not prove a cause. Untested ideas: the model sees two frames instead of one, it gets less text memory than Python's "last 5 steps with reasons", or the faster loop leaves less time between pulses.
- `stale_drops`, `timeouts`, `errors` were 0 in every run. Frame age at decision was 70 to 120 ms.
- Token counts are not comparable. Python's log shows almost no input tokens, so its usage fields probably omit cached input.

## Tests

`bun test` (35 tests, no game or network):

- `controls.test.ts`: parsing, bounds, request bodies, the typebox schema. Property tests.
- `frames.test.ts`: frame age and staleness, `nextFrame`, the bridge client against a local HTTP server, `keepRecentFrames`.
- `loop.test.ts`: the whole loop with a faux pi-ai model and a fake game: stale drop, invalid actions, send failure, deadline, step cap, nudge, at most two images per request, one log line per step with the Python keys.
- `resume.test.ts`: spawns a real process on SQLite, SIGKILLs it after the third pulse, reruns it, and checks that the episode finishes with every pulse sent exactly once. Setting `firstRun = true` in `tools.ts` makes it fail.

## Known limits

- Two `act` calls in one model turn would run one after the other, the second on a frame the model has not seen. The prompt says one call per turn.
- Image tool results are stored in SQLite as base64 (about 0.5 MB a step).
