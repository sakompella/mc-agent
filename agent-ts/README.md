# agent-ts

The agent: one long Sonnet 5.5 conversation on pi-durable that plays Minecraft through the `lamo` client. Design: `../docs/AGENT_DESIGN.md`. Stage 1 (the offline core and a simulator) is built, and the agent plays the real game through the current bridge (`src/live/`). It is liveeval's default agent, label `async`. The goal-first loop that used to live here is gone (ADR-0020; tag `harnesses-final` keeps it).

```sh
bun install
bun run check                         # tsc --noEmit
bun test --timeout 20000              # 135 tests, about 40 s, no game and no network (live.test.ts runs a fake bridge on localhost)
bun run start --sim --minutes 10      # the agent in the simulator with a scripted model
bun run start "walk to the gold block" --seconds 90 [--movement decider|haiku] [--height-grid]   # live
bun run start --session [--init FILE] --seconds 600   # an open session with no objective; FILE is its opening message; lines appended to <run dir>/inbox.txt are messages from a player
bun run smoke all                     # one real call to each service; needs the Claude endpoint and OPENROUTER_API_KEY in ../.env
```

Every Claude call goes to the Anthropic-compatible endpoint at `ANTHROPIC_BASE_URL`, with `ANTHROPIC_API_KEY`, both set in the repo root `.env`. The `start` and `smoke` scripts load it with `--env-file=../.env`, because bun reads `.env` only from the working directory. `src/claude.ts` reads the two variables once at startup and stops with an error that names a missing one.

## How it works

The main model sees one append-only conversation. Events arrive as user messages (a player wrote, health dropped, a screen opened, an action finished, the movement controller handed back), each with what changed, what the bridge applied, the screen as text and the newest picture. The model answers with tool calls.

- **Standing file.** `prompts/agent.md`, 97 words, names no scene, block or person (ADR-0023). `src/standing.ts` reads it at startup and the runtime takes the text as `RuntimeDeps.standing`, the system prompt of the conversation. Every request carries it, so it heads every context window, including the first request after a compaction.
- **Opening message.** A run may have one, or none (`RuntimeDeps.opening`). It is the start of the first user message, word for word, followed by the game-started text, the screen text and the first picture. The first boot event carries it, so a restart from the journal does not send it again. With none, the first user message holds only the game-started text, the screen text and the picture.
- **Messages from players.** A message reaches the model once, as an urgent user message, `A player wrote: "<text>"`, made by `messageNotice` in `reduce.ts`. Nothing tracks it: no inbox in the session, no reply id, no reminder. The model may ignore it, and `recall` finds it later.

| Tool | Kind | What it does |
|---|---|---|
| `move`, `stop`, `interact`, `look`, `press`, `gui` | async | start something in the game and answer "running" at once; the result comes later as an event |
| `notes`, `recall`, `say` | blocking | quick, never touch the game: the scratchpad, a search of the agent's own journal, saying something (`claim` marks a "finished" claim for the evaluator; it is held and the agent shown a new picture, and only a repeat 1 to 60 s later is said and recorded) |

The types enforce the rule. `BlockingTool` has no `touchesGame` flag, so a blocking tool that touches the game does not compile (`src/tools.ts`). An async tool ends the turn once every call of a round is async.

Under the main model:

- **Movement controller** (`controllers.ts`, `policy/`). Always on, movement only. One fixed question set per frame, including `not-movement`, which hands the screen to the GUI controller. Backends: Perplexity Decider through OpenRouter (`policy/decider.ts`, ADR-0019), and Claude Haiku 5.5 with structured outputs through the Claude endpoint (`policy/haiku-mock.ts`; the development mock, and with no added latency the ordinary-model fallback of ADR-0006). Both are pi-ai custom classifier providers behind `classifierPolicy`. The Haiku mock tests the path and the control API, not safety. The controller maps the model's one answer to one bounded input and nothing overrides it: no pixel check, hazard question or veto (ADR-0022). Damage does not stop it either: a health drop leaves the running input and the instruction alone. The next request carries the drop once, as `health` ("dropped from 20 to 14", from the HUD) in the state. A move toward lava goes out as chosen; live tests count lava entries, falls and deaths.
- **GUI controller** (`policy/gui-sonnet.ts`). Sonnet 5.5 at low effort, short bounded request, bounded UI inputs. It works menus from the picture. Screen-state text is a hint. No code moves items.
- **Input controller** (`input-controller.ts`). The only code that sends input: 250 ms leases refreshed to the action's own hard deadline, fences, stop conditions (a new screen or death, added to every move and hold; never damage), unknown outcomes reported as such, restart reconciliation by command id.
- **Observation hub** (`observation.ts`). The newest frame only, plus the `ScreenState` the mod reports (`screen.ts`): the open screen, HUD values, slots while a container is open, chat. It is a closed type with no coordinates, world data, distances, mob health or hotbar. Signals come from it and from the pixels. A change without a signal (health rising, hunger, chat, slots) reaches the session as a `screen` event at most once a second, so the screen text in notices and in the GUI controller's packet is current.
- **Session controller** (`controller.ts`, `reduce.ts`). The one durable reducer. Every change is an event, journaled with the snapshot in pi-durable; `reduce` and `admit` are pure and replayable. `admit` never looks at how old the picture is and never shortens a held action: a slow reply still runs the duration it chose (#20, the user's ruling, 2026-10-15). It refuses only for the mode, the fence and safety revision, the owner of the input, the screen, the capability, input applied since the picture, or a picture the session no longer holds. Each refusal is written to `events.jsonl` as a `refused` line with its path, intent and reason. A refusal later, by the input controller or the bridge, is the action's `rejected` outcome on its `action` line.
- **Compaction** (`compaction.ts`). pi-durable's own compaction with a game-aware policy and a `beforeCompact` summary that starts with the notes page in full, word for word with no truncation, then the running action and its id, recent failures and the screen. pi-durable puts the summary in the first user message of the new context, under the same standing file. Early when idle; at pi-durable's boundaries when busy; old pictures go before text.
- **Simulator** (`sim/`). `GameSim` implements `GamePortV2` (`port.ts`) with a tiny world, frames, screen states and injectable faults, on a `VirtualClock` with hard virtual and real deadlines. `scriptedAgent` is a fake main model built on pi-ai's faux provider.

Fallible operations (the port, model calls, parsers, the frame store) return `better-result` Results.

## Tests

| File | Covers |
|---|---|
| `core.test.ts` | clock deadlines, parsing, the closed ScreenState, tool typing, image limits, reduce invariants (property tests), admission, the opening message in the boot notice, messages, reminders, summaries, journal search |
| `bridge.test.ts` | the simulated bridge's rules; the input controller's leases, fences, stop conditions, lost answers |
| `agent.test.ts` | async tools, rich events, late replies, notes, messages from players, reminders, the GUI controller, a forward move chosen with lava in the picture going out unchanged |
| `compaction.test.ts` | idle vs busy compaction, a request surviving several compactions, an action surviving one, bounded pictures |
| `standing.test.ts` | what the main model is sent, read from the Anthropic request bodies of simulated sessions: the system text is the standing file before and after a compaction; an empty and a non-empty opening message, and no repeat after a restart; a message the model ignores appears once and never in a reminder or a summary; the summary after a compaction heads the context with the notes in full, and `recall` brings back what was compacted out; `say` has no `reply_to`; no owner, assist or reply_to anywhere in a request |
| `hour.test.ts` | a synthetic hour: two deaths, a frame stall, lost commands, the gates below |
| `crash.test.ts` | crash before and after application, kill -9 and restart on the same file |
| `adapters.test.ts` | request shapes and the fixed choices of every backend, no key in any error |
| `live.test.ts` | the live port against a fake bridge over HTTP: applied, refused, timeout and unknown, no resend of a tap, release on revoke, `hold_ms` on every hold (property test); the input controller over it; the PNG decoder; the mod's screen keys; `/height-grid` asked only when on, for the frame just fetched, and left out when missing or another frame's |
| `height-grid.test.ts` | parsing the mod's height grid (property test) and refusing anything but heights; its text; a simulated run with it on; a long session where grids leave with their pictures and requests stay bounded |
| `requests.test.ts` | the complete request bodies of a fixed simulated run (the main model's Anthropic body, the Decider's and the Haiku controller's) compared byte for byte with `fixtures/request-bodies.jsonl`, first written from b9a2828 by `write-request-bodies.ts`, rewritten without the hazard question (ADR-0022) and rewritten for the standing file (main model only: system text, `say` and `recall`, first user message) |

Stage 1 gates, all checked in `hour.test.ts`: no revoked or expired input applied and no key held past its deadline; every action ends in an explicit outcome; scheduling continues after completion and death; the notes stay in view through every compaction, word for word; memory, pictures and disk stay bounded (a simulated hour is about 10 MB); the journal replays to the state; no evaluator value reaches a request.

## Live

`src/main.ts "<objective>" --seconds N --log FILE` is the contract `liveeval` runs (`../docs/LIVE_TESTS.md`). The objective, followed by "When you have done it, say so with say and set claim.", becomes the opening message. The episode ends at `--seconds`, when the agent claims it is done (`say` with `claim`), or on SIGINT or SIGTERM; every key is released at the end. The last stdout line is `outcome: reached|time|stopped` (`reached` means the agent claimed it, not that it got there). Backends: the main conversation is Sonnet 5.5, adaptive thinking at medium effort, through the Claude endpoint; the movement controller is the Decider (`--movement decider`, the default) or Haiku 5.5 with structured outputs (`--movement haiku`); the GUI controller is Sonnet 5.5 at low effort.

- `--height-grid` switches on the mod's height grid (`../mod/README.md` "Height grid", ADR-0001) for the run; it is off by default and `manifest.json` records it as `height_grid`. With it on, the port asks `GET /height-grid?frame=<X-Frame-Id>` after every frame and keeps the grid only if the mod says it is that frame's, the main model gets the grid as a text block right after each picture (when an older picture is replaced by a line of text, its grid is dropped with it), and the movement controller gets it as `height_grid` in its state. A grid the mod cannot give (503, 404 from an older mod, another frame's, a bad body) is left out, never an error. With it off, the requests are exactly the saved baseline of a fixed run: `requests.test.ts` checks it byte for byte.
- `--session` runs an open session instead: no objective, and a claim does not end it, only `--seconds` or a signal. Its opening message is empty unless `--init FILE` gives one: the file's text without its final newline. `manifest.json` records the opening message as `opening`. In either mode a player writes to the agent by appending lines to the inbox file (`--inbox FILE`, default `inbox.txt` in the run directory), one message per line, for example `printf '%s\n' "come to the house" >> logs/runs/<run>/inbox.txt`; `live/inbox.ts` reads it twice a second. Chat events (ADR-0024) will replace the file.
- `live/bridge-port.ts` is `GamePortV2` over the current bridge (`../mod/README.md`), which has no receipts, fencing or bridge clock. It emulates them honestly: a 2xx answer to `/input` is applied, a 4xx refused, a timeout or 5xx unknown. Generations are checked on this side, a revoke sends `release_all`, and every hold carries `hold_ms`, so no key outlives its lease even if the process dies. A tap or look whose outcome is unknown is never sent again. A click at a point is refused: the bridge has none. The bridge clock is this process's clock.
- The screen state comes from the mod's `GET /screen` when it serves one (`live/mod-screen.ts` maps its keys). A 404 means it does not: the screen and HUD are then unknown (`hud: null`), and the agent is told to read menus and health from the picture.
- `live/pixels.ts` decodes the PNG frames into a 16x9 brightness grid for the change and view-jump checks. It tracks nothing, so no anchor is ever reported lost.
- `live/episode.ts` builds the run; `live/steps.ts` writes the step log, one line per input the bridge applied, with the keys `liveeval` reads.

The run directory (`$LAMO_RUN_DIR`, else `logs/runs/<stamp>-<label>`) holds `manifest.json` (with the liveeval context and the fields `tools/runlog.py` indexes), `calls.jsonl` (every main-model reply with its latency, usage, thinking summary and tool calls; every movement and GUI controller call with its answer and latency), `events.jsonl` (every session event), `frames/` (the frames the controllers were asked about) and `session.sqlite` (the agent's pi-durable store, with the whole conversation).

## Not here yet

- The bridge protocol with receipts and fencing (stage 3). The live port emulates it over the current bridge.
- The `card` comparison mode (a rebuilt bounded request per call). It was built and then dropped with the structured state it needed; the async agent is the one design now.
- Planner layer, chat events, client-side auto-respawn (the simulator models it).
- A real-model check of the movement controllers on saved frames (stage 2).
