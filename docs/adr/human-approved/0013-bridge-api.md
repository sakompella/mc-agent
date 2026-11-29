# 0013. Bridge HTTP API with expiring input

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-15 (for now)

## Context

The agent process can stall or crash mid-action.

## Decision

HTTP on a configured loopback port, with a token and a source allowlist. Reads: `/frame` (scaled, full size with `size=source`, or the frame's metadata without pixels with `format=none`), `/screen`, `/chat` and the optional `/height-grid`, `/crosshair` and `/entities`; `/health` and `/stats` report status. `POST /chat` sends a chat message, and `/input` takes keys, look and clicks (ADR-0039). Held keys expire through `hold_ms`; a 3 s watchdog releases everything if no input arrives; a `respawn` tap works only on the death screen.

Input always goes through a control session: `/control/acquire`, `/control/renew`, `/control/stop`, `/control/release` and `/control/status`. `/input` takes one input in an envelope naming the session, generation, sequence, command id and deadline, and refuses anything else. A session fences input by lease and generation, and a lapsed lease releases every key, so a dead broker or script leaves the player still. `/control/status` says how each command ended.

## Consequences

A stalled agent leaves the player still, not running.

## Evidence

`mod/README.md` lists every endpoint, field and refusal; `mod/src/main/kotlin/dev/lamo/BridgeHttp.kt` routes them.

## Amendment (2026-10-26)

The session-less `/input` body and its `GET /input` progress read are gone; scripts take a session like the broker (`tools/src/bridge-control.ts`). Approved by the user, 2026-10-26.

## Amendment (2026-11-29)

`/frame?format=none` answers with the newest frame's metadata and no pixels, so a reader that needs no image makes the client read back and encode none. Approved by Aditya, 2026-11-29.

## Note (2026-10-15)

Approved for now. The user treats it as an implementation detail, not a hard rule, and thinks it can be improved. Replace it if something better comes along; a WebSocket connection is one option they mentioned.
