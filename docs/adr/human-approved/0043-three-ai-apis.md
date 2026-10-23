# 0043. Three AI APIs for agent code

- Status: accepted
- Date: 2026-10-22
- Approved by: the user, 2026-10-23

## Context

Programs the agent writes need model help in three different ways: a one-off question with no history, a fast typed decision among known options, and a full conversation that can use tools. An earlier draft merged the first two into one call. The user rejected that: a typed decision model and a general LLM are different services with different answers, cost and latency.

## Decision

Agent code gets three AI APIs, kept separate:

1. **A standard LLM call with a clean context** (`llm.generate`). No conversation history comes with it.
2. **A typesafe decision call in the Jev style** (`decision.query`, the TypeSafe Jev and Decider request shape). The caller declares a fixed set of typed choices and gets the chosen one with a probability for each. It is not a general model API.
3. **A fork of the main loop** (`mind.fork`). A stateful conversation from a committed snapshot of the main conversation, with its own history and tool policy. Its result returns to the program that awaited it. A fork never gets its own control of the player; game input goes through the same ownership as everything else.

`llm.generate` and `decision.query` take images as frames from the run's own observations or as image files in the agent's workspace, so code can send a crop or an image it made; a fork sees an image through the main loop's tool for viewing one (the user, 2026-10-23). All three are traced and take a model alias that the runtime resolves. Claude and GPT go through their configured endpoints (ADR-0007); decision models go through OpenRouter (ADR-0019). Spend and concurrency are bounded per run as loop guards. Each call's arguments and answer are in the SDK spec (#75); the broker's routing and caps are in the broker spec (#76).

## Consequences

- Reflex (`reflex.run`) is not a fourth AI API. It is one of the two supplied porcelain commands (ADR-0042): the controller agent's instinct behind an SDK call, a loop of `decision.query` calls that choose and renew the held drive. It uses only `decision.query`: no `llm.generate`, no careful movement, no movement review (ADR-0037) and no GUI controller. An answer that would hand off today (`ask-main`, `not-movement`) ends the reflex run instead. It reports how it ended (the user, 2026-10-22) (its controller handed back, with the controller's own reason; the instruction expired; it was cancelled), never a game outcome (ADR-0044).
- The controller agent's instinct is one use of `decision.query` with its fixed choice set; movement and the GUI controller are uses of `llm.generate`.
- The runtime has one table of model aliases for all three APIs. The controller agent keeps one per layer in `agent-ts/src/live/episode.ts`.

## Evidence

`docs/PROGRAMMING_AGENT.md`; the user's comments of 2026-10-22.
