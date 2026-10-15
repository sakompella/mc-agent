# agent-ts

The agent: one long Sonnet 5.5 conversation on pi-durable that plays Minecraft through the `lamo` client. Design: `../docs/AGENT_DESIGN.md`. Stage 1 (the offline core and a simulator) is built, and the agent plays the real game through the current bridge (`src/live/`). It is liveeval's default agent, label `async`. The goal-first loop that used to live here is gone (ADR-0020; tag `harnesses-final` keeps it).

```sh
bun install
bun run check                         # tsc --noEmit
bun test --timeout 20000              # 152 tests, about 30 s, no game and no network (live.test.ts runs a fake bridge on localhost)
bun run src/main.ts --sim --minutes 10   # the agent in the simulator with a scripted model
bun run src/main.ts "walk to the gold block" --seconds 90 [--movement decider|haiku] [--height-grid] [--crosshair] [--entities]   # live, from the repo root
bun run src/main.ts --session --seconds 600   # an open session with no objective; the owner appends lines to <run dir>/inbox.txt
bun run src/smoke.ts all              # one real call to each service; needs the endpoint on model-endpoint.example and OPENROUTER_API_KEY in ../.env
```

## How it works

The main model sees one append-only conversation. Events arrive as user messages (the owner wrote, health dropped, a screen opened, an action finished, the movement controller handed back), each with what changed, what the bridge applied, the screen as text and the newest picture. The model answers with tool calls.

| Tool | Kind | What it does |
|---|---|---|
| `move`, `stop`, `interact`, `look`, `press`, `gui` | async | start something in the game and answer "running" at once; the result comes later as an event |
| `notes`, `recall`, `say` | blocking | quick, never touch the game: the scratchpad, a search of the agent's own journal, talking to the owner (`claim` marks a "finished" claim for the evaluator; it is held and the agent shown a new picture, and only a repeat 1 to 60 s later is said and recorded) |

The types enforce the rule. `BlockingTool` has no `touchesGame` flag, so a blocking tool that touches the game does not compile (`src/tools.ts`). An async tool ends the turn once every call of a round is async.

Under the main model:

- **Movement controller** (`controllers.ts`, `policy/`). Always on, movement only. One fixed question set per frame, including `not-movement`, which hands the screen to the GUI controller. Backends: Perplexity Decider through OpenRouter (`policy/decider.ts`, ADR-0019), and Claude Haiku 5.5 with structured outputs through the endpoint (`policy/haiku-mock.ts`; the development mock, and with no added latency the ordinary-model fallback of ADR-0006). Both are pi-ai custom classifier providers behind `classifierPolicy`. The Haiku mock tests the path and the control API, not safety. The controller maps the model's one answer to one bounded input and nothing overrides it: no pixel check, hazard question or veto (ADR-0022). A move toward lava goes out as chosen; live tests count lava entries, falls and deaths.
- **GUI controller** (`policy/gui-sonnet.ts`). Sonnet 5.5 at low effort, short bounded request, bounded UI inputs. It works menus from the picture. Screen-state text is a hint. No code moves items.
- **Input controller** (`input-controller.ts`). The only code that sends input: 250 ms leases refreshed to the action's own hard deadline, fences, stop conditions, unknown outcomes reported as such, restart reconciliation by command id.
- **Observation hub** (`observation.ts`). The newest frame only, plus the `ScreenState` the mod reports (`screen.ts`): the open screen, HUD values, slots while a container is open, chat. It is a closed type with no coordinates, world data, distances, mob health or hotbar. Signals come from it and from the pixels. A change without a signal (health rising, hunger, chat, slots) reaches the session as a `screen` event at most once a second, so the screen text in notices and in the GUI controller's packet is current.
- **Session controller** (`controller.ts`, `reduce.ts`). The one durable reducer. Every change is an event, journaled with the snapshot in pi-durable; `reduce` and `admit` are pure and replayable.
- **Compaction** (`compaction.ts`). pi-durable's own compaction with a game-aware policy and a `beforeCompact` summary that carries the notes and every unhandled owner message word for word, the running action and its id, recent failures and the screen. Early when idle; at pi-durable's boundaries when busy; old pictures go before text.
- **Simulator** (`sim/`). `GameSim` implements `GamePortV2` (`port.ts`) with a tiny world, frames, screen states and injectable faults, on a `VirtualClock` with hard virtual and real deadlines. `scriptedAgent` is a fake main model built on pi-ai's faux provider.

Fallible operations (the port, model calls, parsers, the frame store) return `better-result` Results.

## Tests

| File | Covers |
|---|---|
| `core.test.ts` | clock deadlines, parsing, the closed ScreenState, tool typing, image limits, reduce invariants (property tests), admission, reminders, summaries, journal search |
| `bridge.test.ts` | the simulated bridge's rules; the input controller's leases, fences, stop conditions, lost answers |
| `agent.test.ts` | async tools, rich events, late replies, notes, owner messages, reminders, the GUI controller, a forward move chosen with lava in the picture going out unchanged |
| `compaction.test.ts` | idle vs busy compaction, a request surviving several compactions, an action surviving one, bounded pictures |
| `hour.test.ts` | a synthetic hour: two deaths, a frame stall, lost commands, the gates below |
| `crash.test.ts` | crash before and after application, kill -9 and restart on the same file |
| `adapters.test.ts` | request shapes and the fixed choices of every backend, no key in any error |
| `live.test.ts` | the live port against a fake bridge over HTTP: applied, refused, timeout and unknown, no resend of a tap, release on revoke, `hold_ms` on every hold (property test); the input controller over it; the PNG decoder; the mod's screen keys; `/height-grid`, `/crosshair` and `/entities` each asked only when its switch is on, for the frame just fetched, left out when missing, malformed or another frame's, and not asked again after a 404 |
| `height-grid.test.ts` | parsing the mod's height grid (property test) and refusing anything but heights; its text; a simulated run with it on; a long session where grids leave with their pictures and requests stay bounded |
| `crosshair-entities.test.ts` | parsing the mod's crosshair target and entities in view (property tests): names with no digit, distances 1 to 12, no key of its own; their text; a simulated run with each switch on; a long session where their blocks leave with their pictures |
| `requests.test.ts` | the complete request bodies of a fixed simulated run (the main model's Anthropic body, the Decider's and the Haiku controller's) compared byte for byte with `fixtures/request-bodies.jsonl` with all three switches off, first written from b9a2828 by `write-request-bodies.ts` and rewritten without the hazard question (ADR-0022) |

Stage 1 gates, all checked in `hour.test.ts`: no revoked or expired input applied and no key held past its deadline; every action ends in an explicit outcome; scheduling continues after completion and death; an owner request stays in view through every compaction; memory, pictures and disk stay bounded (a simulated hour is about 10 MB); the journal replays to the state; no evaluator value reaches a request.

## Live

`src/main.ts "<objective>" --seconds N --log FILE` is the contract `liveeval` runs (`../docs/LIVE_TESTS.md`). The objective becomes the owner's first message, quoted in the first notice with the first picture. The episode ends at `--seconds`, when the agent claims it is done (`say` with `claim`), or on SIGINT or SIGTERM; every key is released at the end. The last stdout line is `outcome: reached|time|stopped` (`reached` means the agent claimed it, not that it got there). Backends: the main conversation is Sonnet 5.5, adaptive thinking at medium effort, through the endpoint; the movement controller is the Decider (`--movement decider`, the default) or Haiku 5.5 with structured outputs (`--movement haiku`); the GUI controller is Sonnet 5.5 at low effort.

- `--height-grid` switches on the mod's height grid (`../mod/README.md` "Height grid", ADR-0001) for the run; it is off by default and `manifest.json` records it as `height_grid`. With it on, the port asks `GET /height-grid?frame=<X-Frame-Id>` after every frame and keeps the grid only if the mod says it is that frame's, the main model gets the grid as a text block right after each picture (when an older picture is replaced by a line of text, its grid is dropped with it), and the movement controller gets it as `height_grid` in its state. A grid the mod cannot give (503, 404 from an older mod, another frame's, a bad body) is left out, never an error. With it off, every request is exactly as before: `requests.test.ts` checks it byte for byte against b9a2828.
- `--crosshair` and `--entities` switch on the other two optional reads of the mod (`../mod/README.md`, ADR-0001), each for the run and each off by default; `manifest.json` records them as `crosshair` and `entities`. They work like the height grid. The port asks `GET /crosshair?frame=<X-Frame-Id>` or `GET /entities?frame=<X-Frame-Id>` after every frame and keeps the answer only if the mod says it is that frame's. A 404 (an older mod) is not asked again; a 503, another frame's answer or a body that is not exactly the shape below is left out, never an error. The crosshair body is `{"name":null}` (sky, or nothing drawn), `{"name":"Stone"}` (farther than 12 blocks) or `{"name":"Stone","blocks":4}` (whole blocks, 1 to 12). The entities body is `{"entities":[{"kind":"Zombie","across":"left","height":"middle","blocks":6}]}`, nearest first, at most 8, `blocks` left out beyond 12; `across` is `far left`, `left`, `centre`, `right` or `far right`, `height` is `high`, `middle` or `low`. A name or kind is an English display name (letters, spaces, apostrophes, hyphens), so no digit, coordinate or count can ride along in it, and a body with any other key is refused. The main model gets each as a text block right after the picture, `Crosshair: Stone, about 4 blocks away` and `Entities in view: Zombie left middle, about 6 blocks away; Cow far right low, more than 12 blocks away` (`none` when the list is empty), in the order height grid, crosshair, entities; an older picture's blocks leave with it. The movement controller gets `crosshair` and `entities_in_view` in its state. With all three switches off, every request is exactly as before.
- `--session` runs an open session instead: no objective, and a claim does not end it, only `--seconds` or a signal. In either mode the owner writes to the agent by appending lines to the inbox file (`--inbox FILE`, default `inbox.txt` in the run directory), one message per line, for example `printf '%s\n' "come to the house" >> logs/runs/<run>/inbox.txt`; `live/inbox.ts` reads it twice a second.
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
