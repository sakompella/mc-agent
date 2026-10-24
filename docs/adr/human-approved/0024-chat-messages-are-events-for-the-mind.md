# 0024. Chat messages are events for the agent

- Status: accepted
- Date: 2026-10-11
- Approved by: the user, 2026-10-11

## Context

The agent of the time read chat only as screen text, at most once a second, so messages faded or repeated. The user talked to it through an inbox file instead of the game.

## Decision

Every chat message, from any sender, reaches the agent once as a chat event when it arrives, in its main conversation. A person doesn't miss a message that pops up, and neither should the agent. The agent sends chat directly through the mod, with no chat screen. There is no inbox file.

## Consequences

The user and other players are treated the same.

## Evidence

The inbox file and screen-text chat of the time (`agent-ts/src/live/inbox.ts`, `mod/src/main/kotlin/dev/lamo/ChatLines.kt`, both since removed). Built in `sandbox/src/bridge/chat.ts` (`chatIntake`), `sandbox/src/events.ts` and the mod's `ChatBuffer.kt`; ADR-0033 says what "once" means.
