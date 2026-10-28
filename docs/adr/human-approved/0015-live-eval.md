# 0015. Live scoring in a restored arena

- Status: accepted
- Date: 2026-10-09
- Approved by: user, 2026-10-19 (written by an agent, 2026-10-09)

## Context

Live runs must be comparable and must not damage the world.

## Decision

`liveeval` builds the scene, saves the arena region 2000 blocks east under open sky, runs the agent (or seats a human), scores from privileged state over RCON, and restores the arena. Each set has one exclusive lock, `arena.lock` (`run/arena.lock` for the default set, `run/sets/<set>/arena.lock` for another), held from backup to restore: runs on one set queue, runs on different sets go on together. `mc.sh up` clears leftover forceloads.

An early-game run records the server's telemetry (`server.jsonl`) and, for the programming agent, the client's own frames (`client-frames/`), and writes `run.json` (schema version 1), from which `result.json` is derived. `run.json` holds the run's trial description: the environment and agent settings it was played under, read before the attempt from the server, the client and the agent's manifest, with what nothing reported left unknown. Runs compare only when their descriptions are equal and fully known. These are evaluator data and never reach the agent.

## Consequences

Scenes come in seeded families (`liveeval/src/scene.ts`), so a suite can run many layouts and each run is still rebuilt from the same seed.

## Evidence

docs/LIVE_TESTS.md
