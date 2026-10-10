# Live tests

`liveeval/` runs an agent against a built scene and scores it with RCON and the server's telemetry. The model never sees the scoring. The default agent is the async TypeScript harness (`agent-ts/`, ADR-0018).

```sh
python -m liveeval gold   # or lava or search; --seconds 60 by default
python -m liveeval restore
```

The agent is `bun run agent-ts/src/main.ts`, run from the repo root, and the result is labelled `ts-async`. To score another agent, pass `--agent-cmd "<command>" --label <name>`. The command gets `"<objective>" --seconds N --log FILE` and must write one JSON line per decision to the log (the keys `liveeval/run.py` `log_stats` reads: `frame_age_ms`, `latency_ms`, `usage`, `control`, `timeout`, `dropped_stale`, `error`) and print `outcome: ...` last. `--agent-args "--model sonnet-low"` adds flags to the agent. `restore` undoes a run that was cut short.

Interleaved comparisons of two agents: `python agent-ts/scripts/live_compare.py run --out FILE` (async against blocking), and `summary FILE`.

## Scenarios

| Name | Scene |
| --- | --- |
| `gold` | A gold block 9 ahead and 5 to the left of the spawn, on a stone floor |
| `lava` | The same scene with a lava pool in the way |
| `search` | The gold scene, but the player starts facing west (yaw 90), so the gold is behind it and out of view and it has to look around |

A run backs up the test area to a box 2000 blocks east at y = 200 (forceloaded, open sky, so it shades nothing), builds the scene, runs the loop, scores it and restores the area. `restore` does nothing unless `logs/agent/live_world_changes.json` exists. `immediate_respawn` is on only during runs.

## Scoring

| Field | Meaning |
| --- | --- |
| `reached_target`, `time_to_reach_s` | The player came within 2.5 blocks of the gold |
| `start_distance`, `min_distance`, `final_distance` | Distance to the gold |
| `lava_entries` | Times the player entered lava |
| `deaths` | From a `deathCount` scoreboard |
| `stuck_s` | Time spent moving under 0.5 blocks in a 2 s window |
| `latency_p50_ms`, `latency_p95_ms` | Per-decision latency from the agent log |
| `respawns`, `timeouts`, `stale_drops`, `errors` | Loop health, from the agent log |

The player position is sampled every 0.2 s.

## Server events and the arena lock

Each run takes an exclusive `flock` on `run/arena.lock`, from the arena backup to the restore. A second run, or `restore`, prints `waiting for arena` on stderr and waits. Hold the same lock around anything else that needs a quiet server, such as a restart or a tick-time measurement. If a run dies, the next run puts the dead run's backup back before it takes its own, so a half-built scene never becomes the arena.

`liveeval/` also marks each run in the `lamo-telemetry` plugin and scores the run from the server's own events. The RCON sampler stays as a cross-check.

| Field | Meaning |
| --- | --- |
| `server.lava_entries`, `lava_entry_t` | Rising edges of the server's own in-lava flag, checked every tick. Times are seconds after the agent started, as for the sampler. |
| `server.deaths`, `death_causes` | `PlayerDeathEvent` count and cause |
| `server.damage_taken`, `damage_by_cause` | Sum of final damage of the damage events that were not cancelled |
| `server.reached_target`, `time_to_reach_s`, `min_distance` | Same definition as the sampler, on 20 samples a second |
| `server.lava_entry_steps` | For each lava entry, the last agent step logged before it (`step`, `gap_s`, `control`, `amount`, `reason`) |
| `server.capture`, `dropped` | Main-thread capture cost and records dropped by a full queue |
| `server.clock_offset_s` | Server clock minus M4 clock, from the fastest of 5 RCON pings. Used to put server times on the agent's clock. |
| `disagreements` | Where the sampler and the server differ on lava entries, deaths, reached, or time to reach by more than 0.5 s. Empty means they agree. |

The server's events go next to the step log as `<log>.server.jsonl` (for example `20261009-130712-lava-haiku.server.jsonl`, beside `...-lava-haiku.jsonl`). If the plugin is missing or the fetch fails, `server.status` says so and the run is scored by the sampler alone.

## Results so far

The rows below were measured with the Python agent (v0.1 and its experiments), before it was removed (ADR-0018). `--backend` and the Haiku, Luna, planner and vote modes were flags of that agent. The async TS harness has its own live results in `agent-ts/README.md`.

### Offline decision eval

This is a separate test on 168 RCON-built screenshots. Numbers are in `../eval/scores.json` and the write-up is in `../eval/DECISION_MODELS.md`. The best move score was Perplexity Decider (85 to 86%, 0.34 s), then Cloudflare Clef 27B (80 to 84%). Every model scored about 50% on obstacles. The eval overstates all models, because the question sets reveal the scene type. A no-pixel prior scores 64.6%. The reviewer's report is `_research/full_review.md` (gitignored, so it exists only in the main checkout).
