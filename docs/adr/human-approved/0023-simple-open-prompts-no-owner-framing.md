# 0023. Simple, open prompts with no owner or assistant framing

- Status: accepted
- Date: 2026-10-11
- Approved by: the user, 2026-10-11; ADR-0011 (the user, 2026-10-09) merged into it on 2026-10-19

## Context

The agent's prompt casts the user as its "owner" and tells it to take up their requests. Model sycophancy already pushes it to help, and the project wants to see what the agent does on its own.

## Decision

Prompts are short and open-ended. The player prompt is shorter than v0.1's 113 words, with no push to think more or less, and one prompt file is read by every harness; today that is the standing file `agent.md` (ADR-0011). A standing file goes into every context window, in the system prompt or as the first message after a compaction. An opening message gives a general goal and may be empty. Working names: `agent.md` and `init.md`. Nothing the agent reads calls the user an owner or asks it to assist anyone; the user is another player and the agent may ignore them. The harness doesn't force replies: messages are not tracked as "unhandled". `notes` and `recall` stay (the user, 2026-10-15): after a compaction the notes page is sent again in full, and `recall` still searches the agent's journal.

## Consequences

Prompt changes are tested before the default changes (ADR-0011). The reminder mechanism may stay for other uses, such as re-showing notes.

## Evidence

ADR-0011 (merged into this one). `agent-ts/src/agent-prompt.ts`, since removed (about 900 words, names gold and lava, casts the user as owner)
