# 0014. Bounded controls, one action per step

- Status: superseded by ADR-0021 (agent decision, 2026-10-15)
- Date: 2026-10-09
- Approved by: Agent, 2026-10-09 (not yet approved by the user)

## Context

Free-form durations and multi-action turns walked the player into danger.

## Decision

A fixed control set: presses of 250, 500 or 1000 ms, turns of 15, 45 or 90 degrees, plus stop, close_menu, respawn and done. One action per step. An invalid reply becomes `stop`.

## Consequences

Blocking TS violated "one action" in 4 lava runs before the v0.1 port.

## Evidence

docs/history/v0-1.md, _research/python_vs_ts_diff_sol.md

## Superseded (2026-10-15)

This described v0.1. The current agent already differs: `move` takes an instruction lasting 3 to 120 s, `interact` holds a button for 250 to 2000 ms, and `look` turns up to 90 degrees. Cruise mode (ADR-0021) keeps the agent moving between decisions, so "one action per step" no longer holds. Careful mode can still use bounded actions; their exact set is left to its ticket.
