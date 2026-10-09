# 0014. Bounded controls, one action per step

- Status: accepted
- Date: 2026-10-09
- Approved by: Agent, 2026-10-09 (not yet approved by the owner)

## Context

Free-form durations and multi-action turns walked the player into danger.

## Decision

A fixed control set: presses of 250, 500 or 1000 ms, turns of 15, 45 or 90 degrees, plus stop, close_menu, respawn and done. One action per step. An invalid reply becomes `stop`.

## Consequences

Blocking TS violated "one action" in 4 lava runs before the v0.1 port.

## Evidence

docs/V0_1.md, _research/python_vs_ts_diff_sol.md
