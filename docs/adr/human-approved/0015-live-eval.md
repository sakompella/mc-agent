# 0015. Live runs rank agents, scored from the server in a restored arena

- Status: accepted
- Approved: the user, 2026-10-19

## Context

Live runs must be comparable and must not damage the world. RCON polling from the client machine every 0.2 s missed exact event times. The offline eval set gives each scene type its own questions, so a no-pixel prior scores 64.6%, and its answers do not predict hazard safety (ADR-0016).

## Decision

- **Live runs rank.** Agents are ranked, and a model is chosen, only by live runs. The offline eval set (tag `eval-final`, with `eval/perception-v2.jsonl` as its fixed perception questions) may compare models on perception, serve as a sanity check, or reject a model; it never chooses one.
- **Scored from the server.** A Paper plugin (`server-plugin/`) logs what happens to the tracked players (position, flags, damage, deaths, respawns, menus) on the server, per run. `liveeval` scores from it, with RCON as a cross-check.
- **A restored arena.** `liveeval` builds the scene, saves the arena region 2000 blocks east under open sky, runs the agent (or seats a human), scores, and restores the arena. Each server has one exclusive lock, `run/servers/<host>-<port>/arena.lock`, held from backup to restore: every set on one server builds in the same arena, so runs on one server queue, and runs on sets with their own servers go on together. `mc.sh up` clears leftover forceloads.
- **Comparable records.** An early-game run records the server's telemetry (`server.jsonl`) and, for the programming agent, the client's own frames (`client-frames/`), and writes `run.json` (schema version 1), from which `result.json` is derived. `run.json` holds the run's trial description: the environment and agent settings it was played under, read before the attempt from the server, the client and the agent's manifest, with what nothing reported left unknown. Runs compare only when their descriptions are equal and fully known.

Telemetry, RCON output and run records are evaluator data and never reach the agent (ADR-0030).

## Consequences

Scenes come in seeded families (`liveeval/src/scene.ts`), so a suite can run many layouts and each run is still rebuilt from the same seed. `docs/LIVE_TESTS.md` describes the runs.
