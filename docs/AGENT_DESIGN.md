# Agent design

This is the design for the next version of the agent. It's a Minecraft agent that runs for hours, keeps choosing what to do, and plays from what a human player would see. It explains the shape of the design and why it took that shape. Commands live in `RUNBOOK.md`, settled decisions in `docs/adr/`, and the vocabulary in `CONTEXT.md`.

As of 2026-10-10 the design is agreed in outline. Stage 1, the offline core and a simulator, is built in `agent-ts/`, and the agent plays the live game through the current bridge, which emulates the protocol of "Safety and recovery" without receipts (`agent-ts/README.md`, "Live").

## Words

A **player** is a human. The AI is **the agent**; its character in the game is `lamo`.

**Async** means the Unreal-style design. The model calls a tool and gets an immediate "running" reply; the action happens in the background, and its real result arrives later as a separate message in the same conversation. How a running action is referred to is up to each tool. One example is "running, id N", where a later message reports the result for id N. Others are a new call that replaces or restarts the old one, or something else. The **goal-first harness** was the earlier `agent-ts` (tag `harnesses-final`): one rebuilt request per step, aimed at one objective that ends with `done`.

## What the agent has to do

Three requirements shape everything else.

- **Keep going.** The agent isn't given a task that ends. It lives in the world, decides what's worth doing, does it, notices what happened, and picks the next thing. A death, an interruption or a finished job is part of the session, not the end of it.
- **Move while it thinks.** Sonnet takes about 2-3 s to decide. The goal-first harness stands still for that time. The agent has to keep moving sensibly through those seconds.
- **Play fair.** A model gets only what is on the player's screen at that moment: the frame, which screen is open, the HUD, open inventories, and anything a hover would reveal about something already visible, such as an item's name. The `lamo` client mod may read those from the game instead of a model reading them from pixels. Coordinates, what block or entity is where, anything out of view, server data and computed facts never reach a model (ADR-0001). Output is keyboard and mouse equivalents. This is the line between our design and bots such as MCJev, which read the world through mineflayer.

Cost shapes it too. Paid decision calls (Perplexity Decider through OpenRouter) cost money, so they're the ones to keep few.

## The shape

The agent is one long-lived Sonnet conversation with mostly non-blocking tools, a movement controller underneath it, and pieces of code that keep it fast and safe.

Tools that start something in the game (`act`, setting the movement controller's instruction, handing off to the GUI controller) are async: they reply "running" at once and report the result later. A tool may block and return its answer directly only when it's quick and doesn't touch the game, such as `notes` or `recall`. When unsure, make it async.

| Part | Job |
|---|---|
| Sonnet 5.5 (adaptive thinking, medium effort) | Decides what to do, reacts to events, sets the movement controller's instruction, writes its notes, talks to you. |
| GUI controller | Sonnet 5.5 at low effort. Takes over whenever the screen isn't the game world (inventory, chest, crafting, chat, any menu). It works the GUI directly from the frame, clicking and typing through bounded UI inputs, then hands back. Text hints from the mod (screen title, slot contents, item names) are extra information, not code that operates menus. |
| Movement controller | Always present, movement only. A model that turns one short visual instruction ("walk to that trunk") into one bounded move from the newest frame, about twice a second. Its backend is swappable. |
| Observation hub | Keeps only the newest frame (no backlog), plus the screen and HUD state the `lamo` mod reports, and runs cheap checks: health dropped, a menu or death screen opened, a tracked target lost, no visible change. |
| Input controller | The only part that sends input. It turns admitted moves into short leases, stops them when a pixel check fires, and fences off stale commands. |
| Session controller | The one durable reducer. It orders events, decides what wakes Sonnet, and checks every model reply before it can act. |
| Recorder | Writes everything to the run directory for logs and replay. Models never read it. |

### Why one long conversation

The goal-first harness rebuilds a small request every step, so its context never grows. That makes requests predictable but the agent shortsighted, because it can't see what it did a few minutes ago. An append-only conversation keeps the same prefix from call to call, so it can reuse the prompt cache. The old async version reached an 88% cache hit rate this way; rebuilt requests reach 0%.

Our evidence carries one warning. The old async version made Sonnet think 3-5 times less and take bigger steps than the goal-first request did. It's likely that the format caused it (tool calls answered by terse "Executed forward 500" results) rather than the length. So tool results and events here are rich text: what changed, what was seen, what was actually applied. The rebuilt request stays available as a comparison mode, `card`, because v0.1's results were measured with it.

### How a move happens

1. The movement controller (in the world) or the GUI controller (in a menu) proposes one bounded input. Sonnet's own proposals go through `act`, which replies "running" at once, so it can keep thinking or answer events.
2. The reply is checked before it can act. Is the agent in a mode to act, and does the reply still hold the input? Did a stop, a new instruction, a death, a restart, a lost connection or picture stream, or a new screen come since its frame? Was any input applied since then (a controller does not even start on a picture older than the last applied input, or while an input is still waiting to be applied), and does the screen still fit? How old the frame is does not count: a slow reply still runs the duration it chose (#20, the user's ruling, 2026-10-15). A reply that no longer fits is rejected and logged with its reason, not followed.
3. The input controller sends the move as 250 ms leases, renewed until the move's own deadline. A new screen, a death, a stop condition the reply asked for, or a stall in the pictures ends it early.
4. The bridge reports when the input was applied, not only accepted: a 202 from `POST /input` means queued, and `GET /input` says how far the game's tick has got. That report, the outcome and the newest frame return to the conversation as an event.

A newer move, from either source, replaces the running one. Only one move is ever in force.

### What wakes Sonnet

A chat message, possible damage on the HUD, a death, menu or disconnect screen, a lost target, a move finishing, and no visible progress for a set time. Frames on their own don't, so a thousand new frames never become a thousand calls.

### The movement controller

Sonnet alone would pause for about 3 s per move. So movement always goes through a faster model underneath it. Sonnet sets a short visual instruction and the movement controller follows it from pixels, with the same checks and leases as any other move. It handles movement only. Its choices include `not_movement`; when it picks that, or the screen isn't the game world, the GUI controller takes over and the movement controller pauses. Choosing what to do stays with the main Sonnet.

The main backend is Perplexity Decider through OpenRouter (ADR-0019). It took about 0.34 s per decision offline and costs about $0.12-0.15 an hour at two decisions a second. For development, a mock backed by Claude Haiku 5.5 through the Claude endpoint stands in. Its output is held to the allowed choices with structured outputs (a JSON schema with an enum). The mock tests the control path, not safety: Haiku is slower, at about 1.5 s, and walked into lava in earlier tests.

The backend is a setting, not a design choice. ADR-0006 asks for an option without a Jev-like model; that's a movement controller backed by an ordinary model, such as Haiku with structured outputs. It's slower than the Decider, so it's the fallback, not the target.

## Memory

Memory has three layers, all owned by the agent.

- **The conversation.** Recent turns verbatim, the last few frames as images and older frames as short text.
- **Notes.** One scratchpad the agent writes itself with a `notes` tool, replacing the whole text each time. It holds what the agent is doing and why, what to come back to, what failed and where it left things. The harness keeps a copy but never edits it. Every version goes into the journal.
- **The journal.** Everything the agent saw and did: its frames, replies, notes and events. It counts as memory because the agent can read it. A `recall` tool searches it and returns the matching text, with a frame where useful. Evaluator data (telemetry, RCON, scene setup) is stored apart and never searchable.

The notes need to stay in view without being repeated every turn. They appear when they change, after every compaction (in full and word for word, at the head of the new conversation), and as a reminder event every N agent turns. N defaults to 20 and is configurable; 0 turns reminders off. A chat message from a player reaches the agent once, as its own event. It isn't tracked, reminded or quoted in summaries; the agent may ignore it, and `recall` finds it later (ADR-0023).

Earlier drafts had activity records, goal trees and a separate store of commitments. They're gone. They came from the rebuilt-request design, where the harness had to hold "what I'm doing" in structured form. In one long conversation, the conversation and the notes carry it.

"I'm done" claims are a lightweight event the agent emits. They change nothing in the agent; the evaluator checks them against telemetry. A claim gets a second look first: the harness holds it and shows the agent a new picture, and only a repeat claim 1 to 60 s later counts.

## Compaction

A long conversation eventually needs compacting. The agent uses pi-durable's own compaction. `backgroundTokens` starts a summary early in the background, `keepRecentTokens` keeps a recent tail verbatim, `reserveTokens` is the hard limit where the next request waits, and a `beforeCompact` hook can decline a compaction or supply its own summary.

The game decides the timing.

- **When the agent isn't busy** (between things, after respawning, waiting, after a conversation with you), compact early, at a soft threshold around half the window, so new work starts fresh.
- **When it's busy** (a hazard in view, a move running, a menu open, a fight), prepare the summary in the background and place it at the next turn boundary. Only the hard limit makes a request wait, and the running lease still expires on its own meanwhile.

Every summary starts with the notes, in full and verbatim, then keeps any running move and its id, recent failures and the last frames. Old images go before any text.

Anthropic's compaction on demand (beta `compact-2026-09-04`) would compact on the server; it is not used. The summary is therefore an ordinary Claude call.

## Safety and recovery

- **Keys can't stay stuck.** Every input carries a deadline in the bridge's own clock. A new control session revokes everything older, late commands are discarded, and repeated command ids return the same receipt. This needs a new bridge protocol, `GamePortV2`, with `acquire`, `submit`, `revoke` and `status`. The current `/input` only reports that a request was accepted.
- **Crashes and restarts.** Running moves are marked unknown, the agent takes a fresh look, and only then continues. An old lease is never resumed.
- **Model failures.** A timeout, a rate limit or an unreadable reply means no new movement and a fresh look.
- **Death.** Respawning is handled on the client side (an auto-respawn option in the bridge mod, or the vanilla `immediate_respawn` gamerule), so no model has to click Respawn. The agent learns it died from the death screen or from the game's death message, which arrives as a system chat event (a player's message with the same words does not count), and from the HUD reset and the view jumping. It notes that its belongings and location are uncertain.

## Later: chat as events

Chat and system messages arrive as chat events in the conversation the moment the client receives them, so the agent can't miss one that scrolls away (ADR-0024, ADR-0033). The client draws no chat lines (#14), so chat is in no frame and not in the screen text; events are the only way chat reaches the agent.

## Later: a planning layer

One long conversation can still drift, because the model that steers is also the one judging whether its plan is any good. The likely next step is a slower model above it, such as Opus through the Claude endpoint or GPT-6 Astra. That model would run its own long-lived conversation, be woken every 60-120 s or on a major event, receive a digest of what happened since its last turn, and write a plan and directives that Sonnet reads. Its latency only affects how fast plans change, not how fast the agent moves. Stage 1 leaves room for it; it isn't being built yet. A useful test is whether a fresh Sonnet in that role helps as much as a stronger model.

## Testing

- **The scene suite** (`liveeval`, 20 seeded layouts) checks movement skills and catches regressions. It needs about 44 runs per version to tell a 20% rate from 50%.
- **Sessions** (`liveeval session`, planned) run one agent for 10-60 minutes through scheduled events: a request, losing sight of you, a death. They check that it keeps playing usefully, remembers what you asked, recovers, and makes true "I'm done" claims.
- **Offline replay** of logged frames tests request and prompt changes on many cases without the game.

## Build order

1. Offline core and simulator with scripted replies (in progress).
2. Saved-frame comparison: Sonnet against the Decider on reviewed frames, under $0.05.
3. Bridge protocol with receipts and fencing, then a few short live checks.
4. Overlap alone, where the next decision starts while the current move still runs.
5. Movement-controller backends compared: the Decider against the non-Jev fallback, about 80 paired runs.
6. Three 10-minute sessions per version, then a one-hour session.

The full proposal this document grew from is `_research/harness_design.md` (local only, gitignored). Where the two disagree, this document wins: it includes the owner's changes since.
