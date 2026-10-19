# 0010. Server-side telemetry for scoring

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09

## Context

RCON polling from the client machine every 0.2 s missed exact event times.

## Decision

A Paper plugin logs what happens to the tracked players (position, flags, damage, deaths, respawns, menus) on the server, per run. `live_eval` scores from it, with RCON as a cross-check. It is evaluator data only (ADR-0001).

## Consequences

Plugin source in `server-plugin/`.

## Evidence

docs/LIVE_TESTS.md
