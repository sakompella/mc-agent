# 0013. Bridge HTTP API with expiring input

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-15 (for now)

## Context

The agent process can stall or crash mid-action.

## Decision

HTTP on a configured loopback port, with a token and a source allowlist. Reads: `/frame` (scaled, or full size with `size=source`), `/screen`, `/chat` and the optional `/height-grid`, `/crosshair` and `/entities`; `/health` and `/stats` report status. `POST /chat` sends a chat message, and `/input` takes keys, look and clicks (ADR-0039). Held keys expire through `hold_ms`; a 3 s watchdog releases everything if no input arrives; a `respawn` tap works only on the death screen.

The broker holds a control session: `/control/acquire`, `/control/renew`, `/control/stop`, `/control/release` and `/control/status`. A session fences input by lease and generation, and a lapsed lease releases every key, so a dead broker leaves the player still. Without a session, plain `/input` works as before.

## Consequences

A stalled agent leaves the player still, not running.

## Evidence

`mod/README.md` lists every endpoint, field and refusal; `mod/src/main/kotlin/dev/lamo/BridgeHttp.kt` routes them.

## Note (2026-10-15)

Approved for now. The user treats it as an implementation detail, not a hard rule, and thinks it can be improved. Replace it if something better comes along; a WebSocket connection is one option they mentioned.
