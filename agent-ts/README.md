# agent-ts

The screenshot agent loop in TypeScript on Bun, built on `@earendil-works/pi-durable` and `@earendil-works/pi-ai`. The model drives the loop through tools, every episode is stored durably so a killed process resumes, and no tool call blocks. The design follows [Unreal Agent](https://unreallabs.ai/blog/unreal-agent/) ("Motivation and Architecture").

Both packages are experimental (1.1.x). Pin the lockfile.

## Run

```sh
tools/mc.sh up                                  # from the repo root
cd agent-ts && bun install
bun run src/main.ts "walk to the gold block" --seconds 90
bun run src/steer-cli.ts "objective: stand on the stone"   # steer the running episode
bun run src/main.ts --resume latest             # after a crash or ctrl-c
bun run check && bun test                       # types and tests, no game needed
```

Flags: `--seconds` (default 60), `--model sonnet|sonnet-low|haiku` (default sonnet), `--log FILE`, `--store FILE`, `--max-steps` (default 200), `--resume <store|latest>`. The last stdout line is `outcome: reached|time|steps|stopped`. Progress goes to stderr, including the steer file path.

Score it with the Python evaluator:

```sh
uv run --with httpx --with python-dotenv python -m agent.live_eval gold --seconds 90 \
  --backend ts-async --agent-cmd "bun run agent-ts/src/main.ts"
```

The key comes from `$MODEL_API_KEY` or `~/.prime/agent/models.json` (`providers.claude.apiKey`). It is held in a closure and never logged. The bridge token comes from `../run/bridge-token`.

## Design: no blocking tool calls

The log of one episode is a sequence of events. The model is called when an event arrives, and it never waits for anything.

```
user      objective + first frame (image)
assistant act(forward, 500)
tool      running: forward 500, id 1.                    <- at once; the run ends, no model call
user      done: id 1, forward 500. Newest frame attached. [image]
assistant act(turn_left, 45)
tool      running: turn_left 45, id 2.
user      Message from the owner: look out for the lava on the left. Newest frame attached. [image]
assistant act(stop)                                      <- replaces id 2 if it still runs
tool      running: stop, id 3. It replaced id 2 (...): the keys were released and id 2 will not report.
user      done: id 3, stop. Newest frame attached. [image]
assistant done(reason)                                   <- ends the episode as reached
```

| Event | Source | Entry |
| --- | --- | --- |
| `running: <control>, id N.` | The `act` tool, at once | tool result (it answers the call) |
| `done: id N, ...` / `failed: id N, ...` and the newest frame | The pulse task when the pulse and a 150 ms settle are over | user message, via `submit` with `requestId: pulse-N` |
| `Message from the owner: ...` or `New objective from the owner: ...` with the newest frame | The steer file, any time | user message, `whenBusy: "steer"`, `requestId: steer-<line>` |
| `No action is running. ...` | The harness, only when nothing is running and the model said nothing useful | user message |

### Why this shape on pi-durable

- **A tool result cannot be added to a call later.** The generation waits for the tool tasks of a round, and each call gets one `pi.tool-result`. So the placeholder is the call's only result, and completion is a separate user-role event. Unreal Agent appends a second result for the same call. We tested what the APIs accept (see below) and chose the form that works on both.
- **The pulse is a conversation-owned background task** (`clef.pulse`, `background: true`), created in the same commit as the act result. It is not owned by the tool, so the round finishes at once. The generation, the pulse and the steering watcher are independent durable work on one log.
- **No model call for the placeholder.** Unreal Agent calls the model again after the placeholder. Here the result says `terminate: true`, so the run ends and the model sleeps until an event. A call right after the placeholder would have nothing to do, and the done event would queue behind it. If an event is already waiting, pi-durable places it at that final boundary and starts the next run (`steeringMode` and `followUpMode` are `all`, so several events arrive together).
- **Steering.** `src/steer.ts` watches `<store>.steer` (one message per line, `echo "..." >> FILE` or `bun run src/steer-cli.ts "..."`). Each line becomes a steering input with the newest frame. When the model is idle it starts a run. When the model is thinking it is placed after the current tool round. A line that starts with `objective:` is a new objective. The request id is the line number, so a restart reads the file again and admits nothing twice.
- **Superseding.** The episode document holds at most one running action. A newer `act` (or `stop`, or `done`) replaces it in one commit: the bridge request of the newer act starts with `release_all`, the older id never reports (its task sees it is no longer current and ends silently), and the newer act's result says `It replaced id N`. Two acts in one turn follow the same rule. The tool description tells the model all this. `stop` is the way to cancel without moving.
- **A late decision is still dropped.** If the model took more than 8 s from its frame, the act is not sent. That result is not a placeholder: it carries a fresh frame and the model is called at once. This is the only act result that does not end the run.
- **Idle watchdog.** If nothing runs and nothing is queued (a model call failed after its retries), the run loop sees three polls in a row with no live task and sends a nudge. The same loop checks the deadline against the wall clock.

| File | Owns |
| --- | --- |
| `src/controls.ts` | The fixed control set and bounds, the typebox schema of `act`, `parseAct` (parse, don't validate), and the bridge request. |
| `src/bridge.ts` | `GET /frame` (PNG, `X-Frame-Id`, `X-Age-Ms`), `POST /input`, frame age and staleness, `nextFrame`. |
| `src/model.ts` | The model as a config value (`ModelSpec`), the endpoint via `createProvider` and the `anthropic-messages` API. |
| `src/episode.ts` | `EpisodeDoc`: deadline, step counter, the one running action, the newest frame shown, outcome. |
| `src/tools.ts` | The `act` and `done` tools, the system prompt, and the `GenerationTask` hooks. |
| `src/pulse.ts` | The `clef.pulse` task: send, wait, report. |
| `src/events.ts` | The text of every event the model sees. |
| `src/steer.ts`, `src/steer-cli.ts` | The steer file watcher and a one-line sender. |
| `src/context.ts` | `elideOldFrames`: the request-time frame window. |
| `src/log.ts` | Turns the transcript into the Python JSONL lines. |
| `src/run.ts` | Opens the harness, submits the episode, polls for the outcome and the deadline, writes the log. |

### Durability

`act` is `replay: "safe"` and idempotent: its decision is a memo, and the commit that sets the running action and creates the pulse task checks the step counter first. The pulse task is a state machine with a checkpoint at every step:

```
send     commit "sending" if this pulse is still the running action  ->  bridge request  ->  commit "wait"
wait     sleep until sent + hold_ms + 150 ms (a wall-clock time in the checkpoint)  ->  commit "report"
report   fetch the newest frame  ->  submit the done event (same requestId on a rerun)  ->  commit: action = null
```

A crash in `sending` does not know whether the request went out, so recovery assumes it did: at most once. A held key expires on its own after `hold_ms`. A crash in `wait` resumes the wait from the stored time. A rerun of `report` submits the same request id, which returns the existing submission.

### Prompt cache

Only appends: the transcript is never rewritten. To keep the request small, `beforeRequest` leaves out the oldest frames, but in steps. A request holds at most 16 frames. When it would hold 17, the oldest 8 become `[earlier frame omitted]` in one go, and the next 7 turns add a frame each without touching anything before it. The cut is a step function of the frame count (`omittedFrames`), so the request prefix is byte-identical between steps, and a property test checks that.

The old hook kept the newest 2 frames. That changes the request one frame earlier on every turn, so only the system prompt and tools before the first changed frame could be read from the cache.

Measured on a synthetic game (`scripts/cache-probe.ts`, 24 steps, Sonnet 5.5 medium, 640x360 frames, through the endpoint, same probe on both builds):

| Build | Cache read / call | Cache write / call | Hit ratio | Read series |
| --- | --- | --- | --- | --- |
| Blocking (2-frame window) | 1450 | 2377 | 0.38 | flat at 1522, writes grow by about 140 per call |
| Async (16-frame window, batches of 8) | 5991 | 993 | 0.86 | grows by about 500 per call, resets at the two batch cuts |

### What the APIs accept

Probed 2026-10-09 through the endpoint (`model-endpoint.example`), raw requests. This is reference [2] of the Unreal Agent post.

| Form | Anthropic Messages (`claude-sonnet-5-5`) | Responses (`gpt-6-luna`, `/v1/responses`) |
| --- | --- | --- |
| Two results for one call, adjacent | 400 `each tool_use must have a single result` | 200 (string or image output) |
| Running result, assistant turn, second result for the same call | 400 `unexpected tool_use_id found in tool_result blocks` | 200 |
| Running result, then a user message with text and an image (same user message, a separate one, or after an assistant turn) | 200 | 200 |

Anthropic refuses two results per call. Unreal Agent's own Anthropic adapter turns the later ones into text blocks in a user message. We use that form on both APIs: one result per call (the placeholder) and the completion as a user message. Acceptance only: the Responses probe did not test whether `gpt-6-luna` reads two results well, because we do not need them.

### The model

`ModelSpec` is `{ id, thinking, maxTokens }`. `MODEL_SPECS` has `sonnet` (`claude-sonnet-5-5`, adaptive thinking, medium effort, the default), `sonnet-low` (`between_tools`, low effort) and `haiku` (`claude-haiku-5-5`, thinking `disabled`). Thinking kinds are `adaptive`, `between_tools` and `disabled`. Sonnet 5.5 rejects `disabled`, so its lowest setting is `between_tools`. Haiku 5.5 rejects `between_tools`. pi-ai cannot build `between_tools`, so `model.ts` wraps the API and rewrites the thinking fields in `onPayload`. Omitting the fields is not "off": Haiku then thinks by default. Tool choice stays `auto`, because Sonnet 5.5 rejects forced tool choice.

### Frames, staleness and latency

The episode document stores the newest frame the model was shown (id, age at fetch, wall-clock fetch time): the first frame, a done event or a steering event. When `act` starts, the frame age is its age at fetch plus the time since. If that is over 8 s, the decision is not sent. `latency_ms` is the time from the frame fetch to the start of the next `act` call, so it includes the model call and durable's own commits.

### Deadline

The deadline is stored in the episode document as wall-clock time. The run loop sets the outcome `time` when it passes, and `act` sends nothing after it or after `--max-steps`. The outcome then aborts every task, including background ones, and releases the keys. Time spent crashed counts against the deadline.

## What pi-durable gives us

- **Storage and resume.** `openNodeSqliteStorage` works on Bun. `Harness.open` plus `root()` returns the same conversation after a restart, `submit({ requestId })` finds the same submission, and `harness.resume()` continues unfinished tasks, including the pulse.
- **Tasks with checkpoints.** The pulse is a durable state machine in an extension's `tasks`. Background tasks are owned by the conversation, so they do not hold the model's run.
- **Documents.** `EpisodeDoc` is committed with the entries and with the pulse's checkpoints, so "which action is current" is decided atomically.
- **Inbox.** `submit` with `whenBusy: "steer"` is the whole mechanism for events and steering.
- **Hooks.** `beforeRequest` for the frame window. `onYield` nudges a plain-text reply back to a tool call when nothing runs.
- **`control: { terminate: true }`.** The placeholder and `done` end the run without another model call.
- **Retries and timeouts.** Failed model calls retry with backoff.
- **Usage.** Token counts are on each assistant entry. `log.ts` reads them.

Not used: compaction (the frame window keeps the context to a few tens of thousands of tokens), subagents, child tasks.

## Log

`../logs/agent-ts/` holds the stores. The JSONL log (`--log`, default `../logs/agent/<time>-ts.jsonl`) has the keys of the Python logs: `t, frame_id, frame_age_ms, dropped_stale, timeout, control, amount, reason, latency_ms, usage, error`, so `live_eval.py` scores it. One line per decision. A pulse that failed to send fills the `error` of its line from the later `failed` event. Usage uses Anthropic's names. The log is written from the transcript when the run ends, so a resumed run gets one line per step and a SIGKILLed run is not lost: resume it. A model call that fails is a line with `error`, and a call the schema rejected is a line with `control: "invalid"`.

## Live results (2026-10-09)

90 s limit, scored by `agent/live_eval.py` (RCON positions). All four variants ran interleaved in one session, in rotating order, in the same arena: 10 lava and 5 gold runs each (`scripts/live_compare.py`; rows in `logs/agent/compare_20261009.jsonl`). `python` is `python -m agent.live_eval` with the default Sonnet backend from commit 5ab8773, `blocking` is this agent before this change (`5ab8773`), `async` is this agent at `2cbd0fd` (the same code ran for the `async-low` runs, at `e0bcb01`, which only adds the model spec), `async-low` is the same with `--model sonnet-low` (Sonnet 5.5, `between_tools`, effort low). "Lava runs" is runs with at least one entry; the interval is the 95% Wilson interval on that rate. "False done" is a `done` call while the evaluator saw the player farther than 2.5 blocks. Latency and decisions per minute are per-run values, averaged (decisions) or medianed (latency).

| Lava, 10 runs | Lava runs (95% CI) | Entries / deaths | Reached | Time to reach (median) | False done | Decisions / min | Latency p50 / p95 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| python | 2/10 (0.06 to 0.51) | 7 / 7 | 8/10 | 35.4 s | 1 | 16.7 | 3.1 / 5.8 s |
| blocking | 8/10 (0.49 to 0.94) | 26 / 26 | 6/10 | 23.4 s | 3 | 24.4 | 1.9 / 2.8 s |
| async | 6/10 (0.31 to 0.83) | 10 / 10 | 7/10 | 18.3 s | 3 | 22.7 | 2.1 / 3.2 s |
| async-low | 10/10 (0.72 to 1.00) | 19 / 19 | 4/10 | 34.8 s | 6 | 19.9 | 2.3 / 3.1 s |

| Gold, 5 runs | Reached | Time to reach (median) | False done | Deaths | Decisions / min | Latency p50 / p95 |
| --- | --- | --- | --- | --- | --- | --- |
| python | 5/5 | 11.4 s | 0 | 0 | 20.0 | 2.1 / 4.7 s |
| blocking | 5/5 | 10.5 s | 0 | 0 | 25.6 | 1.8 / 2.9 s |
| async | 5/5 | 9.9 s | 0 | 0 | 25.3 | 1.6 / 2.2 s |
| async-low | 4/5 | 33.6 s | 1 | 0 | 21.8 | 2.2 / 3.6 s |

Prompt cache, per model call, from the usage in the run logs (all 15 runs of each variant):

| Variant | Calls | Cache read | Cache write | Uncached input | Hit ratio |
| --- | --- | --- | --- | --- | --- |
| python | 224 | 46 | 1244 | 2 | 0.04 |
| blocking | 203 | 1502 | 1970 | 2 | 0.43 |
| async | 145 | 4053 | 572 | 4 | 0.88 |
| async-low | 181 | 4391 | 547 | 4 | 0.89 |

Read this carefully.

- **The cache works as designed.** Async reads 2.7 times more tokens from the cache per call than blocking and writes 3.4 times fewer. The blocking hook rewrote the two newest frames and everything after them on every call.
- **No speed gain.** Decisions per minute are the same as blocking (22.7 to 25.3 against 24.4 to 25.6), and lava p50 is a little higher (2.1 against 1.9 s). The loop is still one model call per action, because the model has nothing to do while a pulse runs. What the design adds is that steering and new objectives are accepted at any time, and that a newer act can replace a running one. The test suite covers both. No live run used them.
- **Lava is not settled.** At 10 runs the intervals overlap: async 6/10 sits between python 2/10 and blocking 8/10 and is not distinguishable from either. Async had 10 entries in total over the 10 runs, blocking 26. Only python against blocking, and python against async-low, are separated. Python is also the slowest (16.7 decisions a minute). The cause of the difference is not isolated. Untested ideas: the model sees 8 to 16 frames here and one frame plus the last 5 steps with reasons in Python, and Python's prompt may differ in how it treats hazards.
- **`between_tools` with low effort is worse live**, although it was the best fast setting offline. It reached in 4 of 10 lava runs, made 6 false `done` calls and entered lava in every run (19 entries), and its p50 latency was not lower (2.3 s). Low effort did not make the loop faster here, and it made the model stop too early. Sonnet at medium stays the default.
- **A known bug in these runs.** In 6 of the 30 async runs the log has an `invalid` line (`Tool done was aborted`) where the `done` line should be: the run loop aborted the `done` call after it set the outcome. The outcome was right and the decision count is unchanged. Fixed at `64f3901` with a test. A gold run on the fixed build reached in 9.8 s with 0 errors and a `done` line.
- `timeouts` and `stale_drops` were 0 for every TS run. Frame age at decision was 65 to 116 ms (per-run p50).

## Tests

`bun test` (48 tests, no game or network):

- `controls.test.ts`: parsing, bounds, request bodies, the typebox schema. Property tests.
- `frames.test.ts`: frame age and staleness, `nextFrame`, the bridge client against a local HTTP server, `elideOldFrames` (window, whole batches, prefix stability as a property).
- `loop.test.ts`: the whole loop with a faux pi-ai model and a fake game. Event order (exact transcript), stale drop, invalid actions, failed send, deadline, step cap, nudge, the frame window and prefix stability in a real run, one log line per step with the Python keys. And the async cases, on a clock that holds a pulse in flight: steering reaches the model while a pulse runs, an `objective:` line, steering while the model is thinking, a newer act replaces the running one and the old id never reports, two acts in one turn, `stop`, `done` cancelling a pulse, and the call that ends the episode writing its own result before the abort.
- `resume.test.ts`: spawns a real process on SQLite and SIGKILLs it, then reruns it. After the third pulse (every pulse sent exactly once). And in the middle of a 1 s pulse (the pulse is not sent again, its done event is still delivered, and the episode finishes with 4 pulses and 4 done events).

## Known limits

- The act result does not carry a frame. The model decides on the frame of the last event, and a decision can be up to 8 s old before it is dropped.
- A done event that races a newer act can reach the log after the act result that replaced its id. The text names the id, and the model reads it as the newest frame.
- Image tool results and events are stored in SQLite as base64 (about 0.5 MB a step).
