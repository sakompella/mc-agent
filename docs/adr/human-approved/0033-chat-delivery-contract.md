# 0033. Each chat message reaches the agent once

- Status: accepted
- Date: 2026-10-15
- Approved by: the user, 2026-10-20; restated for the programming agent on 2026-10-24

## Context

Chat is an event for the agent under ADR-0024. Lost HTTP replies must not insert the same message twice, and identical text from two arrivals is still two messages.

## Decision

Each received chat message reaches the agent once within a run. "Once" means one insertion into its main conversation; later requests may of course include that conversation again.

The implementation may use any stable identity the mod provides, such as a counter or timestamp. The model sees only the message, never that identity. The agent's own messages do not reach the main conversation. All other senders are treated alike, with no duty to answer.

A game-client restart or buffer loss may leave a gap. Agent code sees it as a `chat.gap` event; the main conversation does not. Sends must not duplicate a confirmed message on retry within the game boot.

## Implementation

The boot-and-counter identity, the cursor and gap handling are `chatIntake` in `sandbox/src/bridge/chat.ts`, which `sandbox/src/events.ts` runs for the run's event journal; `sandbox/src/main-loop/game-intake.ts` puts other players' chat into the main conversation; the bridge format and text limits are in `mod/README.md`.

## Evidence

`mod/src/main/kotlin/dev/lamo/ChatBuffer.kt`, `ChatSends.kt`, `ChatBridge.kt`; `sandbox/src/bridge/chat.ts`; `sandbox/test/chat.test.ts`. The controller agent's journal and outbox are at tag `controller-agent-final`.
