# 0024. Chat messages are events for the mind

- Status: accepted
- Date: 2026-10-11
- Approved by: the user, 2026-10-11

## Context

The agent reads chat only as screen text, at most once a second, so messages fade or repeat. The user talks to it through an inbox file instead of the game.

## Decision

Every chat message, from any sender, reaches the agent once as a chat event when it arrives, and goes to the mind (ADR-0021). A person doesn't miss a message that pops up, and neither should the agent. The agent sends chat directly through the mod, with no chat screen. The inbox file is removed once chat events exist.

## Consequences

The user and other players are treated the same.

## Evidence

`agent-ts/src/observation.ts`, and the inbox file and screen-text chat of the time (`agent-ts/src/live/inbox.ts`, `mod/src/main/kotlin/dev/lamo/ChatLines.kt`, both since removed). Built in `agent-ts/src/chat.ts` and the mod's `ChatBuffer.kt`; ADR-0033 (ai-approved, not yet approved by the user) says what "once" means.
