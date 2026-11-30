# 0043. Three AI APIs for agent code

- Status: accepted
- Approved: the user, 2026-11-30

## Context

Programs the agent writes need model help in three different ways: a one-off question with no history, a fast typed decision among known options, and a full conversation that can use tools. A decision model and a general LLM give different answers at different cost and latency, so one call for both does not fit.

## Decision

Agent code gets three AI APIs, kept separate, under one namespace, `mcsdk.ai` (#155):

1. **A standard LLM call with a clean context** (`ai.generate`). No conversation history comes with it.
2. **A typed decision call** (`ai.decide`, the decision model's request shape, ADR-0019). The caller declares a fixed set of typed choices and gets the chosen one with a probability for each. It is not a general model API.
3. **A fork of the main loop** (`ai.fork`). A stateful conversation from a committed snapshot of the main conversation, with its own history and tool policy. Its result, text or JSON that fits a strict schema the program gives, returns to the program that awaited it. A fork never gets its own control of the player; game input goes through the same ownership as everything else.

`ai.generate` and `ai.decide` take images as frames from the run's own observations or as image files in the agent's workspace, so code can send a crop or an image it made; a fork sees an image by reading an image file with `read` (ADR-0042). All three are traced and take a model alias that the runtime resolves. Claude, GPT and decision models each go through their own configured endpoint (ADR-0007, ADR-0019). Model calls in flight are bounded per run and per execution as loop guards, never in dollars, and each call's cost is recorded (ADR-0007). Each call's arguments and answer are in the SDK spec (#75); the broker's routing and limits are in the broker spec (#76).

## Consequences

- Reflex (`reflex.run`) is not a fourth AI API. It is porcelain (ADR-0042): a loop of `ai.decide` calls behind an SDK call that choose and renew the held drive (ADR-0034). It uses only `ai.decide`: no `ai.generate`, no movement review and no GUI controller. An answer that hands off (`ask-main`, `not-movement`) ends the reflex run. It reports how it ended (its controller handed back, with the controller's own reason; the instruction expired; it was cancelled), never a game outcome (ADR-0044).
- The runtime has one table of model aliases for all three APIs.
