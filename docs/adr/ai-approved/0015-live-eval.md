# 0015. Live scoring in a restored arena

- Status: accepted
- Date: 2026-10-09
- Approved by: Agent, 2026-10-09 (not yet approved by the owner)

## Context

Live runs must be comparable and must not damage the world.

## Decision

`agent/live_eval.py` builds the scene, saves the arena to x+2000 under open sky, runs the agent, scores from privileged state, and restores the arena. An exclusive lock on `run/arena.lock` serializes runs. `mc.sh up` clears leftover forceloads. Each run writes a positions sidecar.

## Consequences

Every live result so far comes from one layout; a seeded set of layouts is planned.

## Evidence

docs/LIVE_TESTS.md
