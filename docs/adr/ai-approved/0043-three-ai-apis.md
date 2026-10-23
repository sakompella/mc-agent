# 0043. Three AI APIs for agent code

- Status: accepted as the direction; not built
- Date: 2026-10-22
- Approved by: pending. The user decided the three APIs on 2026-10-22; move to `human-approved/` once he approves this wording.

## Context

Programs the agent writes need model help in three different ways: a one-off question with no history, a fast typed decision among known options, and a full conversation that can use tools. An earlier draft merged the first two into one call. The user rejected that: a typed decision model and a general LLM are different services with different answers, cost and latency.

## Decision

Agent code gets three AI APIs, kept separate:

1. **A standard LLM call with a clean context** (`llm.generate`). A prompt and optional images go in. Text comes out, or a TypeBox-typed object when a schema is given. No conversation history comes with it.
2. **A typesafe decision call in the Jev style** (`decision.query`, the TypeSafe Jev and Decider request shape). The caller declares a fixed set of typed choices. The answer is the chosen option and a probability for each choice. It is not a general model API.
3. **A fork of the main loop** (`mind.fork`). A stateful conversation starts from a committed snapshot of the main conversation, with its own history and its own tool policy: inherited tools stay defined, disabled ones return `ToolDisabled`, task tools may be added. Its result returns to the program that awaited it. A fork never gets its own control of the player; game input goes through the same ownership as everything else.

All three are traced (model, latency, tokens, cost, the calling job and span) and take a model alias that the runtime resolves. Claude and GPT go through their configured endpoints (ADR-0007); decision models go through OpenRouter (ADR-0019). Spend and concurrency are bounded per run as loop guards.

## Consequences

- Reflex (`reflex.run`) is not a fourth AI API. It is one of the two supplied porcelain commands (ADR-0042): the controller agent's instinct behind an SDK call, a loop of `decision.query` calls that choose and renew the held drive. It uses only `decision.query`: no `llm.generate`, no careful movement, no movement review (ADR-0037) and no GUI controller. An answer that would hand off today (`ask-main`, `not-movement`) ends the reflex run instead. It reports how it ended (the user, 2026-10-22) (its controller handed back, with the controller's own reason; the instruction expired; it was cancelled), never a game outcome (ADR-0044).
- Today's instinct is one use of `decision.query` with its fixed choice set; movement and the GUI controller are uses of `llm.generate`.
- Today's aliases are per layer, resolved in `agent-ts/src/live/episode.ts`: `opus` and `sonnet` for the mind, `sonnet` and `haiku` for movement, and `decider`, `decider-flash`, `mercury` and `haiku` for instinct. The runtime needs one table for all three APIs.

## Evidence

`docs/PROGRAMMING_AGENT.md`; the user's comments of 2026-10-22.
