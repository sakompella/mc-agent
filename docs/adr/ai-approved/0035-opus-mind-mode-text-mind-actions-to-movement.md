# 0035. Opus is the mind by default; the mind knows the action mode; movement hears of the mind's direct actions

- Status: accepted
- Date: 2026-10-17
- Approved by: Agent, 2026-10-17, for issue #12 (not yet approved by the user). The third decision below is the user's, 2026-10-17, as relayed in the ticket brief.

## Context

ADR-0021 makes Opus 5.5 the mind above the two action modes, and ADR-0019 requires a Sonnet-only setup to stay possible. Until now the main conversation ran on Sonnet 5.5 only. The mind also had no way to read which action mode ran, and a direct action of its own (a look, a press, an interact) ended the running hold without the layer that follows its instruction hearing of it.

## Decision

- **Opus 5.5 is the mind by default.** The main conversation runs on `claude-opus-5-5` with adaptive thinking at medium effort and a summarized display, the settings Sonnet 5.5 had. `--mind opus|sonnet` picks it; `sonnet` keeps the Sonnet-only setup, which with `--mode careful --movement sonnet` has no other model. `manifest.json` records `mind` and the mind's model id and request fields. In `calls.jsonl` the service of a mind turn is `mind`, so it names no model.
- **The mind is told the action mode.** Every notice that carries the screen text, and the compaction summary, say `Action mode: cruise.` or `Action mode: careful.` with a short plain phrase on what that means. The text is read from `control.actionMode`, the one value the reducer holds, and is rebuilt at each notice, so a later switch (#13) needs no second copy. It is harness state, not game data: it reveals nothing the screen would not (ADR-0030). Only the mind gets it. The packets of instinct, movement and the GUI controller do not change.
- **Movement is told what the mind did directly.** After a look, press or interact the mind ran itself, the instruction stands and the controller relaunches as before: it is informed, not paused. The outcome of each such action waits on the instruction and goes out once, in the controller's next packet as `mindActions`, like a health drop does. Careful movement's request lists them. Instinct's packet holds the field, its request does not show it, so the Decider's question set and saved request bodies stay as they are.

## Consequences

- Opus is slower than Sonnet (the mind's turns took 3 to 4 s in the check of this ticket), so goal changes and chat answers take that long. The controllers keep running during a turn. A goal change revokes the running input as every new instruction does, so in cruise the drive's keys let go at that moment, and instinct drives again only when its first answer under the new goal arrives.
- A reply a controller started under the old goal is refused as `stale-basis` once the new goal is set (control contract, rule 3). An input already in flight to the mod can still apply in the moment before the revoke reaches it; that gap is the contract's "not yet met" item and stays.
- `agent-ts/test/mind.test.ts` covers the three decisions with scripted stand-ins and no paid call.

## Evidence

`agent-ts/test/mind.test.ts`, `agent-ts/test/standing.test.ts` ("the action mode in the mind's text"), `agent-ts/test/adapters.test.ts`, the Opus check recorded in `.audit/ticket-program/reports/t12-mind-over-modes-writer.md`.
