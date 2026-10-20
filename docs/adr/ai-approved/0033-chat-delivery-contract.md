# 0033. Each chat message reaches the mind once

- Status: accepted
- Date: 2026-10-15
- Approved by: the user, 2026-10-20

## Context

Chat is an event for the mind under ADR-0024. Lost HTTP replies and agent restarts must not insert the same message twice, and identical text from two arrivals is still two messages.

## Decision

Each received chat message reaches the mind once within a run, including across agent restarts. "Once" means one insertion into its conversation; later requests may of course include that conversation again.

The implementation may use any stable identity the mod provides, such as a counter or timestamp. The model sees only the message, never that identity. The agent's own messages are journaled but go to no model. All other senders are treated alike, with no duty to answer.

A game-client restart or buffer loss may leave a gap. Record it in the journal and logs, not in model input. Sends must not duplicate a confirmed message on retry within the game boot.

## Implementation

The current boot-and-counter identity, cursor, journal delivery, outbox, gap handling and text limits live in `agent-ts/README.md`, under "Chat delivery implementation", and the bridge format in `mod/README.md`.

## Evidence

`mod/src/main/kotlin/dev/lamo/ChatBuffer.kt`, `ChatSends.kt`, `ChatBridge.kt`; `agent-ts/src/chat.ts`; `agent-ts/test/chat.test.ts` and `chat-session.test.ts`.
