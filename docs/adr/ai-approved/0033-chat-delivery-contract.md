# 0033. Chat delivery: once per run across agent restarts, gaps reported

- Status: accepted
- Date: 2026-10-15
- Approved by: Agent, 2026-10-15, for issue #6 (not yet approved by the user). The delivery contract itself is the user's gate answer of the same day, as relayed in the ticket brief.

## Context

ADR-0024 says every chat message reaches the agent once, when it arrives, and that the agent sends chat directly. It does not say what "once" means across a lost HTTP answer, a crash of the agent, or a crash of the game, nor how a sent message is kept from going out twice.

## Decision

"Exactly once" means one committed chat event in the agent's journal per arrival at the mod, and so one insertion into the conversation. It does not mean the model reads the text once, because the conversation is sent again with every request.

- **Within a run, across agent restarts.** A restart is the agent process exiting and starting again into the same run directory (`LAMO_RUN_DIR`), which reopens `session.sqlite`. Not across a crash or restart of the game client: the agent notices it and logs the gap.
- **Identity.** The mod numbers each message it receives from 1 within a boot (`GET /chat`, `mod/README.md`). A message is its boot and number, never its text. Two identical texts are two events. The sender is the name in the message's sender profile, null for a system message, and a message is the agent's own when that profile id is the local player's. Nothing is parsed out of the text.
- **Reads remove nothing.** The agent reads after its cursor. The cursor is committed in the same journal commit as the event it comes from, so receipt and insertion are one step. An arrival at or below the cursor of its boot is not journaled, so a repeated fetch, a lost answer or a replay changes nothing.
- **Delivery.** The conversation takes the notice under the request id `chat-<boot>-<number>`. The arrival stays in the session state as undelivered until the agent journals that the conversation has it, and a start delivers those again. The conversation drops a repeated request id, so a crash anywhere between the commit and the acknowledgement still gives one insertion.
- **Own messages** are journaled and go to no model. **Every sender is worded alike**, with no owner or assistant framing and no duty to answer (ADR-0023).
- **Gaps.** A run's first read, made in `start()` before the boot event, only marks where the run starts, so messages from before it are not its own. A new game boot, or a mod buffer (256 messages) that dropped arrivals past the cursor, is journaled as a gap and written to the run's events log. It is not shown to a model.
- **Sending.** The `say` tool puts a message into an outbox in the session state, in the same commit, under an id made from the journal event (`say-<event id>`). The effect posts it to `POST /chat`; the mod sends an id once per boot and answers a repeat with `duplicate`. Success is journaled and clears the outbox entry. A start posts the pending entries again under the same ids, so a restart sends each message once within a game boot. The `say` call waits for the answer and returns it as its tool result ("Said in game chat." or why it was not confirmed). A failed post is journaled and not retried. A resend at start, which no tool call waits for, tells the model once with a notice. A message the game took whose answer was lost may be reported as unconfirmed although it appeared.
- **Limits.** The mod refuses text over 256 characters (the game's own chat limit; the agent's older limit was 500), blank text, and characters a player cannot type (the server disconnects a client that sends one). Text from the mod is cut to 500 characters.

## Consequences

Messages sent while the agent is down arrive when it starts again, provided the game kept them. A message in the buffer past 256 is lost, and the gap says how many. A game restart loses what the agent had not read, and the gap says so with no count. A delivery that fails inside a run is not retried until the next start, so a later message can be delivered before it. Reads of an older boot arriving after a newer one would move the cursor back, which the agent's own poll loop never produces because its polls do not overlap.

## Evidence

`mod/src/main/kotlin/dev/lamo/ChatBuffer.kt`, `ChatSends.kt`, `ChatBridge.kt`; `agent-ts/src/chat.ts`; `agent-ts/test/chat.test.ts` and `chat-session.test.ts`.
