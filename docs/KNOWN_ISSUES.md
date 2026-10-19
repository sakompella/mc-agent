# Known issues

What is broken, weak or unfinished today, most important first. Measured results are in `LIVE_TESTS.md` ("Results so far"); open questions for the user are GitHub issues.

## 1. Claims do not match reaching

In the claim A/Bs of 2026-10-18 and 2026-10-19, today's agent claimed early in 1 to 6 of 20 runs per arm and missed a claim after reaching in 1 to 7. Most early claims come about 3 blocks from the gold's centre, where `liveeval` (2.5 blocks) does not count a reach. None of the tested fixes (a second look, a reach sentence, the crosshair target, a `done` choice for instinct) gave a clear gain; they live on unmerged branches. Whether 3 blocks should count as reaching a 2x2 block is open. `reached` from the server is the score; a claim never is.

## 2. Cruise drives past a reached target

Instinct has no answer for "the instruction is done", so in cruise it keeps driving after it reaches the target and hands back only once the target has left the picture. On `doorway-4`, 9 cruise runs of the claim-reach A/B kept driving and ended 15 to 77 blocks away. `--instinct-done` (branch `claim-next`) fixes most of these and adds early hand-backs at about 3 blocks.

## 3. Cliffs

Every `cliff-0` run of the height-grid names A/B fell into the pit once and none reached the gold. Older `v1` passes show the same.

## 4. Lava in cruise

Careful Haiku had no lava entry in 72 runs. Cruise with the Decider entered lava in 3 of 72 runs. In one death the Decider's height grid showed `Lava` cells and it still walked in.

## 5. Control contract gaps

Two rules are not yet met (`CONTROL_CONTRACT.md`, "Not yet met"): the mind's direct tools build their basis when the tool runs, and an input already in flight to the mod can still apply after a stop, for at most 250 ms.

## 6. Waiting on the user

- #29: ask jump as its own question, or put a threshold on P(jump-forward).
- #30: a confidence floor for instinct.
- #31: the cruise review cadence (5 s).
- Two ADR questions: ADR-0003 says bStats is on, but `server/plugin-config/` turns it off; ADR-0019 allows the Decider through OpenRouter, and Decider Flash and Mercury Decide use the same route.
- Code left from the Clef setup that today's setup does not use: `clef-m5/`, `tools/check_live.sh`, `server/clef-mc.service` and the VM path (`MC_SERVER_UNIT`) in `tools/mc.sh`.

## 7. Smaller

- A `liveeval` unit test took the live `run/arena.lock` while a compare waited on it (2026-10-18). Tests should use their own lock file.
- World backups from 2026-10-09 (the first server's world and the old ClefBot player file) are in the ignored `backups/` folder of the main checkout. The server-box world was made fresh from the seed, so the old stone floor at the spawn is not in it.
