# Known issues

Most important first.

## 1. Shadow bug

Every Sonnet live run so far happened in shadow.

- **Cause.** `live_eval.save_world()` copies the test box (x 880 to 920, y 76 to 84, z 90 to 140) to y = 200, directly above the arena. The copy blocks the sky until `restore_world()` clears it after the run. The owner's spectator screenshot shows the dark arena.
- **Fix idea.** Put the backup far away horizontally (for example x + 2000, same y, forceloaded), or use structure files. Then rerun all four scenarios.
- **State.** The slab was cleared on 2026-10-09 (checked with RCON).

## 2. Lava safety

Sonnet walked into the lava pool in both lava runs. Rerun after the shadow fix before drawing conclusions. Options are a stricter prompt about hazards ahead, shorter pulses near hazards, or a second check before moving forward.

## 3. Latency

About 3 s per decision. The bot stands still while it waits, because pulses expire. Ideas are a lower effort or `between_tools` on easy frames, shorter reasons, smaller frames, and overlapping the frame fetch with inference.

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

`agent/tests/test_policy.py::test_a_detour_always_ends` can fail with a Hypothesis `too_slow` health check on a slow machine. Raise the deadline or suppress that one check.
