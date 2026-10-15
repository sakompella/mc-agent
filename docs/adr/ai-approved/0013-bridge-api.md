# 0013. Bridge HTTP API with expiring input

- Status: accepted
- Date: 2026-10-09
- Approved by: Agent, 2026-10-08 and 2026-10-09 (not yet approved by the owner)

## Context

The agent process can stall or crash mid-action.

## Decision

HTTP on port 8766 with a token and a source allowlist: `/frame`, `/input`, `/stats`, `/health`. Held keys expire through `hold_ms`; a 3 s watchdog releases everything if no input arrives; a `respawn` tap works only on the death screen.

## Consequences

A stalled agent leaves the player still, not running.

## Evidence

mod/README.md

## Note (2026-10-15)

The user treats this as an implementation detail, not a hard rule. Replace it if something better comes along; a WebSocket connection is one option they mentioned.
