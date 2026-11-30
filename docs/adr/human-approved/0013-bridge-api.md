# 0013. Bridge HTTP API with expiring input

- Status: accepted for now
- Approved: the user, 2026-11-29

## Context

The agent process can stall or crash mid-action.

## Decision

HTTP on a configured loopback port, with a token and a source allowlist, serves the frame, the screen's reads, chat and input. Held keys expire through `hold_ms`; a 3 s watchdog releases everything if no input arrives; a `respawn` tap works only on the death screen.

Input always goes through a control session: `/control/acquire`, `/control/renew`, `/control/stop`, `/control/release` and `/control/status`. `/input` takes one input in an envelope naming the session, generation, sequence, command id and deadline, and refuses anything else; there is no session-less input. Scripts take a session as the broker does (`tools/src/bridge-control.ts`). A session fences input by lease and generation, and a lapsed lease releases every key, so a dead broker or script leaves the player still. `/control/status` says how each command ended.

## Consequences

A stalled agent leaves the player still, not running.

`mod/README.md` lists every endpoint, field and refusal (clicks: ADR-0039); `mod/src/main/kotlin/dev/lamo/BridgeHttp.kt` routes them.

The API is an implementation detail, not a hard rule, and can be improved: replace it if something better comes along, such as a WebSocket connection.
