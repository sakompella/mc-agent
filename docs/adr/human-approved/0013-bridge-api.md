# 0013. Bridge HTTP API with expiring input

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-15 (for now)

## Context

The agent process can stall or crash mid-action.

## Decision

HTTP on port 8766 with a token and a source allowlist: `/frame`, `/input`, `/stats`, `/health`. Held keys expire through `hold_ms`; a 3 s watchdog releases everything if no input arrives; a `respawn` tap works only on the death screen.

## Consequences

A stalled agent leaves the player still, not running.

## Evidence

mod/README.md. The API has grown since, with the same token, allowlist and expiring input: `/screen`, `/height-grid`, `/crosshair`, `/entities`, `/chat`, clicks (ADR-0039, ai-approved) and timing headers. `mod/README.md` lists them all.

## Note (2026-10-15)

Approved for now. The user treats it as an implementation detail, not a hard rule, and thinks it can be improved. Replace it if something better comes along; a WebSocket connection is one option they mentioned.
