# 0035. Opus is the mind by default; the mind knows the action mode; movement hears of the mind's direct actions

- Status: accepted
- Date: 2026-10-17; updated 2026-10-20
- Approved by: the user, 2026-10-20, for the mind model choice and unrestricted model ids. The mode text was agent-approved for issue #12, 2026-10-17; direct-action delivery was approved by the user, 2026-10-17.

## Context

ADR-0021 makes Opus 5.5 the mind above the two action modes, and ADR-0019 requires a Sonnet-only setup to stay possible. The user confirmed on 2026-10-20 that serious live tests use Opus, Sonnet is fine for intermediate steps, and `--mind` should accept any model id rather than a fixed list.

The mind also needs to know which action mode runs. When it acts directly, the controller following its instruction needs to hear what happened without losing that instruction.

## Decision

- **Opus 5.5 is the mind by default and for serious live tests.** Sonnet is fine for intermediate steps. `--mind MODEL` accepts any model id. The `opus` and `sonnet` aliases keep their existing ids, `claude-opus-5-5` and `claude-sonnet-5-5`. The Sonnet-only setup remains possible with `--mind sonnet --mode careful --movement sonnet`. Every id uses the existing Anthropic-compatible endpoint and the same adaptive thinking at medium effort with a summarized display. Selecting an id does not add another API route or guarantee that the endpoint serves it. `manifest.json` records the supplied `mind` value and the resolved model id and request fields. In `calls.jsonl` a mind turn has service `mind` and records the model that answered.
- **The mind is told the action mode.** Every notice that carries the screen text, and the compaction summary, say `Action mode: cruise.` or `Action mode: careful.` with a short plain phrase on what that means. The text is read from `control.actionMode`, the one value the reducer holds, and is rebuilt at each notice, so a later switch (#13) needs no second copy. It is harness state, not game data: it reveals nothing the screen would not (ADR-0030). Only the mind gets it. The packets of instinct, movement and the GUI controller do not change.
- **Movement is told what the mind did directly.** After a look, press or interact the mind ran itself, the instruction stands and the controller relaunches as before: it is informed, not paused. The outcome of each such action waits on the instruction and goes out once, in the controller's next packet as `mindActions`, like a health drop does. Careful movement's request lists them. Instinct's packet holds the field, its request does not show it, so the Decider's question set and saved request bodies stay as they are.

## Consequences

- Opus is slower than Sonnet (the mind's turns took 3 to 4 s in the check of this ticket), so goal changes and chat answers take that long. The controllers keep running during a turn. A goal change revokes the running input as every new instruction does, so in cruise the drive's keys let go at that moment, and instinct drives again only when its first answer under the new goal arrives.
- A reply a controller started under the old goal is refused as `stale-basis` once the new goal is set (control contract, rule 3). An input already in flight to the mod can still apply in the moment before the revoke reaches it; that gap is the contract's "not yet met" item and stays.
- Arbitrary ids use the built-in mind model metadata, including image support and a 1M context limit. A model with different capabilities or request settings may need a later provider change.
- Offline tests check aliases, arbitrary model ids in request bodies and CLI parsing, with no model call. `agent-ts/test/mind.test.ts` covers the mode and direct-action decisions with scripted stand-ins.

## Evidence

`agent-ts/test/claude.test.ts`, `agent-ts/test/main.test.ts`, `agent-ts/test/mind.test.ts`, `agent-ts/test/standing.test.ts` ("the action mode in the mind's text"), `agent-ts/test/adapters.test.ts`, the Opus check recorded in `.audit/ticket-program/reports/t12-mind-over-modes-writer.md`.
