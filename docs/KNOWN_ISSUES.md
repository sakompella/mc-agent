# Known issues

Most important first.

## 1. False `done` near the target (new)

In the two runs with the extra hazard prompt line, Sonnet sent `done` 3.8 and 4.5 blocks from the gold. It said the gold was "at arm's reach". No baseline run did this. Two runs are too few to say the prompt caused it. Check it before relying on `reached` from the agent. The evaluator's `reached_target` is the real score.

## 2. Lava safety

Shadow bug closed (2026-10-09). The backup now goes to x + 2000, y = 200, so nothing shades the arena. Four valid runs of the baseline prompt gave 0 lava entries and 0 deaths. The earlier 7 entries came from the shadow. Remaining weakness: in one run Sonnet walked 1000 ms pulses with lava in view while searching. A prompt line to cap pulses near hazards did not help and was reverted (see LIVE_TESTS.md). Next steps if lava matters: more runs with a harder pool (wider, centered on the path), and a hazard-aware pulse cap in code.

## 3. Latency

Sonnet takes about 2 to 3 s per decision (p95 up to 7 s). Haiku takes about 1.1 s (p95 1.4 s), and that is the floor of the request through the endpoint: image size, output length, a reused client and explicit caching changed it by under 100 ms (see AGENT_LOOP.md). Haiku modes are fast but not reliable enough in the lava scene (LIVE_TESTS.md). Luna (none or low) reaches the gold more often than Haiku but takes about 2 s a decision and also walks into lava in every run. Next ideas: a code-side hazard guard on the letters the model sends, a Sonnet check only when Haiku says `lava`, `water` or `drop`, or a faster planner with a smaller frame.

## 3b. Haiku loop gaps

- 3 to 10% of replies do not parse and become `stop`. Log the raw reply to see why.
- Haiku reports `clear` with lava ahead, and says the target is `mid` when none is visible.
- Two live runs per cell cannot rank prompts. Run 5 or more before keeping a prompt change.

## 4. Leftover world edits and backups

- The stone floor from the first runs is still at y = 76 around the spawn. The original grass and flowers there are lost.
- The old ClefBot player file is in `backups/playerdata-044613`.
- A world backup from before the Paper switch is in `backups/20261009-042212`.
- Both backups are ignored through `.git/info/exclude`. They exist only in the `clef-minecraft` checkout, not in the mirror.

## 5. Untracked files

Decide whether to commit or ignore each one.

- Paper's `server/bukkit.yml`, `server/commands.yml`, `server/help.yml`, `server/permissions.yml` and `server/plugins/`.
- Two test scripts, `tools/effort_test.py` and `tools/compact_test.py`.

These files exist only in the `clef-minecraft` checkout. The mirror does not have them.

## 6. Flaky property test

Fixed. `test_a_detour_always_ends` now disables the `too_slow` health check and the deadline, because it generates 40 filtered perceptions per example. 26 tests passed three times in a row.

## 7. Leftover forceloaded chunks

Fixed. 3072 chunks around x 2000 to 4000, z 2000 to 3000 stayed forceloaded after an `eval_gen` run was killed partway; its `finally` cleanup never ran. They kept ticking: removing them took the server's average tick from 7.6 ms to 0.7 ms (p99 9.3 ms to 1.5 ms). `tools/mc.sh up` now runs `forceload remove all` first, so a killed `eval_gen` or `live_eval` can't leave arenas loaded across restarts. Only `eval_gen`, `live_eval` and the server bench forceload chunks, and none of them run during `mc.sh up`.
