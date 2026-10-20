# Known issues

What is broken, weak or unfinished today, most important first. Measured results are in `LIVE_TESTS.md` ("Results so far"); open questions for the user are GitHub issues.

## 1. Claims do not match reaching

In the at-target tests of 2026-10-18 and 2026-10-19, today's agent claimed early in 1 to 6 runs per arm and missed a claim after reaching in 1 to 7 (A/Bs of 10 and 20 runs per arm; table in `LIVE_TESTS.md`). Most early claims come about 3 blocks from the gold's centre, where `liveeval` (2.5 blocks) does not count a reach. None of the tested fixes (a second look, a reach sentence, the crosshair target, a `done` choice for instinct) gave a clear gain; they live on unmerged branches. Whether 3 blocks should count as reaching a 2x2 block is open. `reached` from the server is the score; a claim never is.

## 2. Cruise drives past a reached target

Most runs that reached the target and never claimed it drove through it: in the claim-next A/B, 22 of 27 went more than 5 blocks past, a median 2.2 s after reaching, and in 18 no picture reached the mind in between. Instinct often answers `stop` near the target (52 of 93 stops within 2.5 blocks, over 200 runs), but under the standing instruction its next answer drives on. Instinct has no answer for "the instruction is done". Two switches test fixes: `--instinct-done` (`claim-next`, an unmerged branch) cut walk-offs from 7 to 4 of 20 (not significant) and raised early claims from 1 to 5, from hand-backs at about 3 blocks; `--stop-hands-back` (on main, off by default; instinct's stop hands the instruction back to the mind) has no live result yet; the combined claim A/B will measure it.

The mind can also call `reconsider` again and again with no new picture while a drive runs (run `20261019-060519-gold-6-careful-haiku`, 19.6 to 30.2 s), and called it seven times in a row in `20261020-152628-session-plains-1500-500-lp-cruise-600-1`, each call keeping its turn open. `--reconsider-ends-turn` (a test switch, off by default) ends the turn at a successful `reconsider`; it has no live result yet.

## 3. Cliffs

Every `cliff-0` run of the height-grid names A/B fell into the pit once and none reached the gold. This is a floor effect of the scene: the pit is 4 deep and starts about 6.5 blocks out, past the 5-block height grid, and a fall into it cannot be climbed out of. In 42 of 60 seeds the pit touches the platform edge, not the "ground round it" that `LIVE_TESTS.md` describes. A fairer family, `cliff_ledge` (a 2-deep pit with a ledge to climb), is in liveeval (suite `cliff-ledge.json`); `grid-names-2` is `grid-names` with `cliff_ledge` 0 in place of `cliff` 0, and the older suites keep the old cliff. On `cliff_ledge` (2026-10-19, 12 runs per arm) cruise fell into the pit in 11 runs and reached 4; careful fell in 4 and reached 1 (`LIVE_TESTS.md`, "Cliff ledge").

## 4. Lava in cruise

Careful Haiku had no lava entry in 72 runs. Cruise with the Decider entered lava in 3 of 72 runs. In one death the Decider's height grid showed `Lava` cells and it still walked in. In a second A/B (162 hazard runs, 2 lava deaths) both deaths were steps into a pool beside the agent: the height grid covers only the 5 columns ahead, so it never showed that pool. `--height-grid --grid-from 0` adds the agent's own column and the ones beside it using the same current-frame rays. It is off by default and has no live result yet. Unseen cells still stay unknown; only making rank 0 the default would change ADR-0030.

## 5. Control contract gaps

Two rules are not yet met (`CONTROL_CONTRACT.md`, "Not yet met"): the mind's direct tools build their basis when the tool runs, and an input already in flight to the mod can still apply after a stop, for at most 250 ms.

## 6. Waiting on the user

- #29: ask jump as its own question, or put a threshold on P(jump-forward).
- #30: a confidence floor for instinct.
- #31: the cruise review cadence (5 s).
- Resolved 2026-10-20: bStats is on, matching the vanilla-like server decision. Instinct model selection now covers the measured trade-off among Decider, Mercury Decide and other candidates.
- The VM server path (`MC_SERVER_UNIT`) in `tools/mc.sh` remains as an unused fallback. The old Clef loop and check script have been removed.

## 7. Smaller

- A `liveeval` unit test took the live `run/arena.lock` while a compare waited on it (2026-10-18). Tests should use their own lock file.
- World backups from 2026-10-09 (the first server's world and the old ClefBot player file) are in the ignored `backups/` folder of the main checkout. The current server host's world was made fresh from the seed, so the old stone floor at the spawn is not in it.
