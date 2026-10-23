# Agent design

The agent plays Minecraft for hours from what a player sees. It keeps choosing what to do, and keeps moving while it thinks. This file says what shape it has and why. How each part works, its flags and its tests are in `../agent-ts/README.md`; the rules every change of control must keep are in `CONTROL_CONTRACT.md`; decisions are in `adr/`; the words are in `../CONTEXT.md`.

The agent plays the live game through the bridge (`agent-ts/`, liveeval's default agent). It stays the default until its successor, an agent that writes its own programs, replaces it (`PROGRAMMING_AGENT.md`).

## What the agent has to do

- **Keep going.** The agent isn't given a task that ends. It lives in the world, decides what's worth doing, does it, notices what happened, and picks the next thing. A death, an interruption or a finished job is part of the session, not its end.
- **Move while it thinks.** The mind takes seconds per turn. The agent has to keep moving sensibly through those seconds.
- **Play fair.** The agent may do what a human player could do in most fair situations, with extra mod hooks when useful (ADR-0030). Prefer capability over a keyboard-and-mouse-only interface. Any F3 or F3-style information, coordinates, hidden world state, RCON and telemetry stay out of model input.

Cost shapes it too. Instinct's decision calls (Perplexity Decider through OpenRouter, ADR-0019) cost money, so they are the ones to keep few.

## The shape

| Part | Job |
|---|---|
| Mind | One long-lived conversation, Opus 5.5 by default (`--mind`, ADR-0021, ADR-0035). Holds purpose, goals and plans, sets the instruction the action layers follow, talks in chat, writes its notes, and switches the action mode. |
| Instinct | In cruise mode: a fast decision model (Decider v1.2 by default, `--instinct`) that updates a held drive from the newest frame, often (ADR-0034). |
| Movement | In careful mode: Sonnet or Haiku 5.5 (`--movement`) choosing each bounded action. In cruise it reviews now and then and may take over (ADR-0037). |
| GUI controller | Sonnet 5.5 at low effort. Takes over whenever the screen isn't the game world (inventory, containers, crafting, menus) and clicks points of the screen (ADR-0039), then hands back. |
| Observation hub | Keeps only the newest frame, plus the screen and HUD state the mod reports, and notices changes: health dropped, a screen opened, a death. |
| Input controller | The only part that sends input. It renews holds in short leases, fences off stale commands and reports what the bridge applied. |
| Session controller | The one durable reducer. It orders events, decides what wakes the mind, and admits or refuses every reply (control contract). |
| Recorder | Writes everything to the run directory for logs and replay (`LOGS.md`). Models never read it. |

Tools that start something in the game (`move`, `mode`, `stop`, `interact`, `look`, `press`, `gui`, and with the `--look-around` test switch `look_around`) are async: they reply "running" at once and report the result later as an event. A tool may block and answer directly only when it is quick and doesn't touch the game (`notes`, `recall`, `say`, `reconsider`).

### Why one long conversation

A rebuilt request per step (the goal-first harness, tag `harnesses-final`) keeps the context small but makes the agent shortsighted: it can't see what it did a few minutes ago. An append-only conversation keeps the same prefix from call to call, so it reuses the prompt cache. An early async version reached an 88% cache hit rate this way; rebuilt requests reached 0%. That version also made Sonnet think 3 to 5 times less, likely because of terse tool results ("Executed forward 500"), so tool results and events here are rich text: what changed, what was seen, what was applied.

### Why two action modes

The models that judge 3D space best are the slowest, and the fast ones steer well but judge routes badly (ADR-0021). So the mind works on the scale of plans, and under it the agent either cruises (keeps moving while instinct steers, acting on frames up to about a second old) or goes carefully (movement picks each action and nothing moves meanwhile). Only the mind and movement switch modes; no harness rule does (ADR-0022, ADR-0037). There are no guards: nothing vetoes a move toward lava or an edge, and live tests count falls, lava entries and deaths (ADR-0022).

### How a move happens

1. Instinct or movement (in the world), the GUI controller (in a menu) or the mind's own direct tool proposes an input.
2. The reducer admits it only if it is the reply it waits for and its basis is still current: same fence, safety revision, instruction revision and action mode, and no input of another path applied since its picture. How old the frame is does not count (control contract, rule 3).
3. The input controller sends it: a drive as 250 ms leases renewed until a newer hold or a stop, a bounded move for its own duration.
4. The bridge reports when the game thread applied the input, not only that it queued it (`GET /input`). That report and the outcome return to the conversation as an event. A direct-action completion includes a frame whose capture is proven to follow the applied input, waiting up to 1.5 s for it; if none comes, the completion is text only. Terminal accounting and the events behind it do not wait, so such an event can reach the mind before the completion.

### What wakes the mind

A chat message, a health drop, a death or menu screen, an action finishing, a hand-back from instinct or movement, a switch by movement, and the idle wake: 30 s with nothing delegated and nothing new, or the wait the mind chose with `reconsider`. Frames on their own don't, so a thousand new frames never become a thousand calls.

## Memory

- **The conversation.** Recent turns verbatim, the last few frames as images and older frames as short text.
- **Notes.** One scratchpad the agent writes itself with `notes`, replacing the whole text each time. It is shown when it changes, in full at the head of every compaction summary, and as a reminder every N agent turns (default 20; 0 turns reminders off).
- **The journal.** Everything the agent saw and did. `recall` searches it. Evaluator data (telemetry, RCON, the scene) is stored apart and never searchable.

A chat message reaches the mind once, as its own event, and is not tracked or reminded (ADR-0023, ADR-0024, ADR-0033). A claim ("I'm done", `say` with `claim`) changes nothing in the agent; it is said and recorded when made, and the evaluator checks it against the server.

Automatic memory curation (a continual harness) was dropped; the direction is the agent's own writable notes (ADR-0042).

## Compaction

The agent uses pi-durable's compaction. When the agent isn't busy it compacts early, at a soft threshold; when it is busy it prepares the summary in the background and places it at the next turn boundary, so only the hard limit makes a request wait. Every summary starts with the notes in full and the action mode, then keeps any running action, recent failures and the last frames. Old images go before any text. The summary is an ordinary Claude call: Anthropic's server-side compaction is not used.

## Safety and recovery

- **Keys can't stay stuck.** Every hold expires in the bridge (`hold_ms`), the bridge watchdog releases everything after 3 s without input, and a stop or a switch moves the fence so late replies are refused. An input already in flight to the mod can still apply after a stop, for at most 250 ms (`CONTROL_CONTRACT.md`).
- **Restarts.** The agent restarts into the same run directory from its journal. Running actions are marked unknown and never resumed; chat is delivered once across restarts (ADR-0033).
- **Model failures.** A rate limit (429) or an overloaded service (529) is waited out and the same request sent again, so the call still gets its answer; while it waits the run is paused (keys released, no controller decides, the time limit stops) and the evaluator freezes the game, and a run paused for 15 minutes in all ends as rate-limited. A timeout, a rate limit that outlasts the call or an unreadable reply means no new input. After three failed instinct calls in a row the drive lapses and the mind is told (ADR-0034).
- **Death.** The mind is told it died, that every movement instruction is gone, and that where it is and what it carries are uncertain until it looks. Live eval runs turn on the `immediate_respawn` gamerule; otherwise the mind's `press respawn` works only on the death screen.

## Testing

- **Offline.** A simulator with a scripted model on a virtual clock, and fixed request bodies, so a change that alters what a model is sent shows in the tests (`(cd agent-ts && bun run check && bun test --timeout 20000)`).
- **Live scenes.** `liveeval` runs seeded scene families and suites, compares arms in pairs and reports rates with intervals (`LIVE_TESTS.md`). Telling 20% from 50% takes about 44 runs per arm.
- **Chat.** `python -m liveeval chat` checks that every message reaches the agent once across restarts.
- **Offline benchmarks** of the decision models (`../eval/`) are diagnostics only (ADR-0017).
- **Open sessions.** `python -m liveeval session` scores 10 and 60 minute runs in the normal world for time stuck, deaths and targets per 10 minutes. Results: `results/2026-10-20-longer-play.md`.
- **Test switches.** An experiment sits behind a switch that is off by default and leaves every saved request body as it was. What live runs showed for each is in `results/2026-10-23-test-switch-evidence.md`; the flags are in `../agent-ts/README.md`.
- **Memory.** Scheduled events in a session and scoring it for remembering are part of the design.

The proposal this design grew from is `_research/harness_design.md` (local only, gitignored). Where the two disagree, this file wins.
