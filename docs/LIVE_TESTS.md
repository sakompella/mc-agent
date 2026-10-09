# Live tests

`agent/live_eval.py` runs the agent against a built scene and scores it with RCON. The model never sees the scoring.

```sh
python -m agent.live_eval gold   # or lava; --seconds 60 by default
python -m agent.live_eval restore
```

`--backend` defaults to `sonnet`. Other values: `haiku`, `luna` (with `--agent-args "--effort none|low"`), `planner` (with `--agent-args "--executor luna --effort low"`), `vote`. `restore` undoes a run that was cut short.

## Scenarios

| Name | Scene |
| --- | --- |
| `gold` | A gold block 9 ahead and 5 to the left of the spawn, on a stone floor |
| `lava` | The same scene with a lava pool in the way |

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

## Results so far

### Offline decision eval

This is a separate test on 168 RCON-built screenshots. Numbers are in `../eval/scores.json` and the write-up is in `../eval/DECISION_MODELS.md`. The best move score was Perplexity Decider (85 to 86%, 0.34 s), then Cloudflare Clef 27B (80 to 84%). Every model scored about 50% on obstacles. The eval overstates all models, because the question sets reveal the scene type. A no-pixel prior scores 64.6%. The reviewer's report is `_research/full_review.md` (gitignored, so it exists only in the main checkout).
