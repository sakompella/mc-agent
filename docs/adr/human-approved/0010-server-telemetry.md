# 0010. Server-side telemetry for scoring

- Status: accepted
- Approved: the user, 2026-10-09

## Context

RCON polling from the client machine every 0.2 s missed exact event times.

## Decision

A Paper plugin logs what happens to the tracked players (position, flags, damage, deaths, respawns, menus) on the server, per run. `liveeval` scores from it, with RCON as a cross-check. It is evaluator data only (ADR-0030).

## Consequences

The plugin's source is in `server-plugin/`; `docs/LIVE_TESTS.md` describes how runs use it.
