# 0023. Simple, open prompts with no owner or assistant framing

- Status: accepted
- Approved: the user, 2026-11-15

## Context

The controller agent's first prompt (`agent-ts/src/agent-prompt.ts` at an early commit: about 900 words, naming gold and lava) cast the user as its "owner" and told it to take up their requests. Model sycophancy already pushes it to help, and the project wants to see what the agent does on its own.

## Decision

Prompts are short and open-ended. The player prompt, the main loop's system prompt (`systemPrompt` in `sandbox/src/main-loop/prompts.ts`), has no push to think more or less. It says what the agent can do and nothing on how. The run's first message states a general goal, `Objective: TEXT`, and the time limit; the system prompt has neither (#162). Nothing the agent reads calls the user an owner or asks it to assist anyone; the user is another player and the agent may ignore them. The harness doesn't force replies: messages are not tracked as "unhandled".

## Consequences

Prompt changes are tested before the default changes.
