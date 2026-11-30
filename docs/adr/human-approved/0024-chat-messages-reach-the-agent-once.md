# 0024. Chat messages reach the agent once, as events

- Status: accepted
- Approved: the user, 2026-10-24

## Context

An agent that reads chat only as screen text, at most once a second, sees messages fade or repeat; the earlier agent did, and the user talked to it through an inbox file instead of the game. A person doesn't miss a message that pops up, and neither should the agent. Lost HTTP replies must not insert the same message twice, and identical text from two arrivals is still two messages.

## Decision

Every chat message, from any sender, reaches the agent once within a run, as a chat event when it arrives. "Once" means one insertion into its main conversation; later requests may of course include that conversation again. The agent's own messages do not reach the main conversation. All other senders, the user included, are treated alike, with no duty to answer. There is no inbox file.

The implementation may use any stable identity the mod provides, such as a counter or timestamp. The model sees only the message, never that identity. A game-client restart or buffer loss may leave a gap. Agent code sees it as a `chat.gap` event; the main conversation does not.

The agent sends chat directly through the mod, with no chat screen. Sends must not duplicate a confirmed message on retry within the game boot.

## Consequences

The boot-and-counter identity, the cursor and gap handling are `chatIntake` in `sandbox/src/bridge/chat.ts`, which `sandbox/src/events.ts` runs for the run's event journal; `sandbox/src/main-loop/game-intake.ts` puts other players' chat into the main conversation. The mod's side is `ChatBuffer.kt`, `ChatSends.kt` and `ChatBridge.kt`; the bridge format and text limits are in `mod/README.md`.
