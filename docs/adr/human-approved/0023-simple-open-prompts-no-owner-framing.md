# 0023. Simple, open prompts with no owner or assistant framing

- Status: accepted
- Date: 2026-10-11
- Approved by: the user, 2026-10-11; short-prompt decision from 2026-10-09 folded in on 2026-10-19; restated for the programming agent on 2026-10-24

## Context

The controller agent's first prompt cast the user as its "owner" and told it to take up their requests. Model sycophancy already pushes it to help, and the project wants to see what the agent does on its own.

## Decision

Prompts are short and open-ended. The player prompt, the main loop's system prompt (`systemPrompt` in `sandbox/src/main-loop/prompts.ts`), has no push to think more or less. (The controller agent's prompt was held under v0.1's 113 words; that limit governed it alone.) It says what the agent can do and nothing on how. The run's first message states a general goal, `Objective: TEXT`, and the time limit; the system prompt has neither (Aditya, 2026-11-15, replacing the system prompt section of 2026-10-26, #162). Nothing the agent reads calls the user an owner or asks it to assist anyone; the user is another player and the agent may ignore them. The harness doesn't force replies: messages are not tracked as "unhandled".

## Consequences

Prompt changes are tested before the default changes.

## Evidence

`agent-ts/src/agent-prompt.ts` at an early commit (about 900 words, names gold and lava, casts the user as owner); the controller agent's later prompts are at tag `controller-agent-final`
