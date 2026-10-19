# 0015. Live scoring in a restored arena

- Status: accepted
- Date: 2026-10-09
- Approved by: user, 2026-10-19 (written by an agent, 2026-10-09)

## Context

Live runs must be comparable and must not damage the world.

## Decision

`liveeval/run.py` builds the scene, saves the arena to x+2000 under open sky, runs the agent, scores from privileged state, and restores the arena. An exclusive lock on `run/arena.lock` serializes runs. `mc.sh up` clears leftover forceloads. Each run writes a positions sidecar.

## Consequences

Scenes come in seeded families (`liveeval/scene.py`), so a suite can run many layouts and each run is still rebuilt from the same seed.

## Evidence

docs/LIVE_TESTS.md
