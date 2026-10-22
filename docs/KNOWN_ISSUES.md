# Known issues

What is broken, weak or unfinished today, most important first. Measured results are in `LIVE_TESTS.md` ("Results so far"). Questions that wait on the user and the plan for what to build and run next are at the end of this file.

The evidence named below (`logs/` and `.audit/ticket-program/reports/`) is git-ignored and lives only on the M4 (the client machine). A copy of this repo on another machine has the code and these notes, not the run directories.

## 1. The agent reaches the target and never claims it

In the at-target tests (`LIVE_TESTS.md`), many runs get within 2.5 blocks of the gold and never say done. The latest and largest, the focused at-target test of 2026-10-20 (79 scored runs, cruise Decider alone against cruise Decider with `--instinct-done`, 10 passes of 4 layouts, Opus mind), shows the `done` arm no better. At 2.5 blocks, baseline against `done`: reached 21 of 40 and 24 of 39; reached and claimed 9 and 9; early claims 2 and 5; reached and never claimed 12 and 15; walked more than 5 blocks off after reaching 11 and 12. Counted at 3.5 blocks the picture is the same (claimed after reaching 11 and 12). Evidence: `logs/compare/at-target-focused.jsonl` and `at-target-focused.detail.json`; the run directories are in `logs/runs/` of the `claim-next` worktree, which the arms ran from.

What we know about the cause:

- Cruise drives through a reached target. In the claim-next A/B, 22 of 27 runs that reached and never claimed went more than 5 blocks past, a median 2.2 s after reaching, and in 18 no picture reached the mind in between.
- Instinct often answers `stop` near the target (52 of 93 stops within 2.5 blocks, over 200 runs), but under the standing instruction its next answer drives on. Instinct has no answer for "the instruction is done".
- `--instinct-done` (a done choice for instinct) and `--stop-hands-back` (instinct's stop hands the instruction back to the mind) did not fix it. In the six-arm at-target test (84 runs, 14 per arm, cut early at a budget cutoff) the best count of reached-then-claimed was 7 of 14 for `done`, against 5 of 14 for the baseline, with 2 early claims. Stop hand-back showed no clear gain: careful 8 reached and 7 claimed against 10 and 6, cruise 8 and 5 against 7 and 5. Earlier, `--instinct-done` cut walk-offs from 7 to 4 of 20 and raised early claims from 1 to 5; the walk-off cut did not repeat in the focused test.
- Most early claims come about 3 blocks from the gold's centre, where `liveeval` (2.5 blocks) does not count a reach. Scored at 3.5 blocks, early claims fall from 2 to 0 for the baseline and from 5 to 2 for `done` in the focused test. Whether 3 or 3.5 blocks should count as reaching a 2x2 block is open (questions below).
- "Claimed after reach" does not show the agent had stopped. Nobody has yet checked the position and held input at claim time.
- The same failure shows in open sessions: in `lp-careful-600-pilot-v2` the agent walked over target 1 at 121 s, did not know, and searched on. `--announce-reach` (evaluator) tells it. In the at-target tests nothing tells it.

`--instinct-done`, `--done-touch` and `--reach-wording` live only on the frozen `claim-next` branch. `--stop-hands-back` is on main. The server's `reached` is the score; a claim never is.

## 2. Doorway: the agent does not go through the gap

On `doorway` layouts the target is behind a wall with a gap. Of 18 runs of `doorway-4` in the six-arm at-target test, 2 reached and 8 never moved more than 0.2 blocks. The doorway pilots of 2026-10-20 (45 s, Opus mind, careful Haiku and cruise Decider) reached 3 of 8 with `--mind-observe-seconds 10`, and 3 of 16 with `--search-guidance`, with and without periodic pictures; 4 of 8 and 8 of 16 never moved half a block. A partial A/B of the later fixes ran 4 of 32 runs: in `doorway-4` pass 1 the two arms with the four search switches reached and claimed (runs of 38.9 s and 46.7 s), the two arms without did not reach in 90 s. Four runs say nothing. See `LIVE_TESTS.md`, "Doorways".

Causes found offline (reports `doorway-offline-evidence.md`, `doorway-diagnosis-2.md`):

- Fixed: a look's completion went to the mind as text with no picture, in all 36 look completions of the 24 pilot runs, so the mind could not see what it had looked at. A look now waits up to 1.5 s for the first picture that shows it (`5643b3d8a`).
- The mind's first move was a 90-degree look in 16 of the 24 pilot runs (all 12 runs of `doorway-0` and `doorway-4`), which turns away from the gap. Then comes a broad instruction such as "look around for a gold block and walk to it". The controller can follow that forever by turning. In the 24 pilot runs the Decider made 127 looks and 32 forward moves or drives, careful Sonnet 71 looks and 7 moves, careful Haiku 110 and 27. The no-progress notice never fired in the scan-only runs, because turning changes the picture.
- Every run whose instruction named a gap or a direction moved. Every run that kept the scan-only text did not. Hypothesis, not tested: the mind's instruction is too vague for the controller, and the mind does not use what it sees to say where to walk.
- `--scan-hands-back` and `--look-around` target the scanning loop. Live evidence so far is the 4 partial A/B runs.

## 3. Search drifts away from the last found spot

In open sessions on `plains-1500-500` (`LIVE_TESTS.md`, "Longer play") the agent finds target 0 and then searches for target 1, 11 to 25 blocks away (median 19). In the first five sessions target 1 was never reached; the agent left westward each time (nearest after reaching target 0: 20, 9.8, 20, 23 and 14 blocks). With search guidance v2 target 1 was reached in two sessions: once by chance, once after the agent saw it. Careful moves are slow by design (about 0.5 blocks/s: 0.25 to 1 s presses, about 3 s per Haiku decision), so stays near 60 s are common while it searches close to a spot. Between look-arounds a careful agent stayed inside a 3-block circle for 64 s (`lp-careful-600-pilot-v2`). In `lp-careful-600-pilot-la` the agent was 43 blocks from target 1 at 45 s and 51 at 60 s, never closer than 14 blocks. In pilot-v2 the agent did not notice that it had reached target 1 and drifted 100 to 150 blocks off. Evidence: run directories `logs/runs/20261020-*-session-plains-1500-500-lp-*` and `.audit/ticket-program/reports/longer-play-report.md`.

## 4. The agent sees a target only within about 12 blocks

A live probe aimed the camera straight at a flush 2x2 gold target over grass. In the agent's 640x360 picture it covers 183 yellow pixels at 8 blocks, 21 at 12, 5 at 16, 2 at 20 and 1 at 21.6. The client window and source frame are 854x480, so larger pictures are upscales with no new detail; a human at 1920x1080 would see about 5 times the pixels of the native frame. A ray check of the 33 hops of the area found a clear line from the reach point to the next target for 9; 19 are hidden only by grass and flowers, 5 by terrain. So most finds are a coverage search. Evidence: `.audit/ticket-program/reports/longer-play-run/probe/` (frames) and `visibility.jsonl`. A bigger window is a question for the user.

## 5. The mind calls `reconsider` again and again

`reconsider` is a blocking tool, so each "Noted" result gave the mind another turn with no new picture, and each call kept the turn open and held back every non-urgent event. It happened in run `20261019-060519-gold-6-careful-haiku` (19.6 to 30.2 s) and, with 20 to 24 calls in a row, 2.5 to 4 s apart, in each of three stuck spans (49 to 149 s, 292 to 514 s, 515 to 583 s) of `20261020-152628-session-plains-1500-500-lp-cruise-600-1`. `--reconsider-ends-turn` (off by default) ends the turn at a successful `reconsider`. It is built and reviewed. The four 10-minute sessions that used it had other causes of stays in their notes; there is no A/B of it.

## 6. Cruise drives into drops the height grid shows

In `lp-cruise-600-1` the Decider drove forward about once a second into a ravine west of the start; the grid showed drops of 3 to 8 blocks a second before, and a movement review said keep. The run ended in a fall death and 9 falls. Cruise also fell in 11 of 12 runs on the cliff ledge (item 9). There are no guards (ADR-0022); this is a measurement, not a missing rule. Whether a longer grid helps (`--grid-ahead`) is in `LIVE_TESTS.md`.

## 7. Water

- In `lp-cruise-600-pilot-ar` cruise drove off a ledge into a deep water hole (bottom 6 blocks down) and spent 354 s in water, with 258 drowning damage. It rose with jump held and sank each time the drive ended: a new mind instruction, a look-around or a lease gap ended the drive. At 152 to 171 s it sat on the bottom with no input. Hypothesis: a drive that survives those events would keep it afloat; the design is in "Next steps".
- In `lp-careful-600-pilot-ar` the agent walked into a lake, dropped into a stone ravine under it and stayed 330 s, jumping at walls it took for steps.
- Earlier, in the Decider v1.2 gold-6 check, the agent fell into water, swam up once the mind asked, then swam away.

Water or drops ended or wrecked 5 of the 8 longer-play sessions. The agent wanders 40 to 150 blocks from the waypoint chain, so hazards anywhere inside the survey radius count.

## 8. A look-around is pre-empted by a move

A `look_around` ends early when any other action starts, including a controller's drive under a standing instruction. In `lp-careful-600-pilot-ar` at about 146 s the mind wrote that its turns did not seem to have applied. A late movement-review switch to cruise also arrived after its instruction had expired. The drive-carry switch (Next steps) would let a drive and a look-around coexist.

## 9. Cliffs

Every `cliff-0` run of the height-grid names A/B fell into the pit once and none reached the gold. This is a floor effect of the scene: the pit is 4 deep and starts about 6.5 blocks out, past the 5-block height grid, and a fall into it cannot be climbed out of. In 42 of 60 seeds the pit touches the platform edge, not the "ground round it" that `LIVE_TESTS.md` describes. A fairer family, `cliff_ledge` (a 2-deep pit with a ledge to climb), is in liveeval (suite `cliff-ledge.json`); `grid-names-2` is `grid-names` with `cliff_ledge` 0 in place of `cliff` 0, and the older suites keep the old cliff. On `cliff_ledge` (2026-10-19, 12 runs per arm) cruise fell into the pit in 11 runs and reached 4; careful fell in 4 and reached 1 (`LIVE_TESTS.md`, "Cliff ledge").

## 10. Lava in cruise

Careful Haiku had no lava entry in 72 runs. Cruise with the Decider entered lava in 3 of 72 runs. In one death the Decider's height grid showed `Lava` cells and it still walked in. In a second A/B (162 hazard runs, 2 lava deaths) both deaths were steps into a pool beside the agent: the height grid covers only the 5 columns ahead, so it never showed that pool. `--height-grid --grid-from 0` adds the agent's own column and the ones beside it using the same current-frame rays. It is off by default and has no live result yet. Unseen cells still stay unknown; only making rank 0 the default would change ADR-0030.

## 11. Control contract gaps

Two rules are not yet met (`CONTROL_CONTRACT.md`, "Not yet met"): the mind's direct tools build their basis when the tool runs, and an input already in flight to the mod can still apply after a stop, for at most 250 ms.

## 12. Smaller

- A `liveeval` unit test took the live `run/arena.lock` while a compare waited on it (2026-10-18). Tests should use their own lock file.
- World backups from 2026-10-09 (the first server's world and the old ClefBot player file) are in the ignored `backups/` folder of the main checkout. The current server host's world was made fresh from the seed, so the old stone floor at the spawn is not in it.
- The VM server path (`MC_SERVER_UNIT`) in `tools/mc.sh` remains as an unused fallback.
- An at-target run on 2026-10-20 failed three times with "agent wrote no steps" (`gold-6` pass 4, `done` arm) and was given up; cause not found.
- A detached compare that ends cannot tell the coordinating agent. The six-arm at-target test ended at 09:25Z on 2026-10-20 and nobody noticed for hours. Supervisors now write a completion file, a line in `.audit/ticket-program/reports/LIVE_DONE.log` and a best-effort desktop notification. None retries or confirms delivery.

## Open questions for the user

From the longer-play and at-target work of 2026-10-20. Gate means the longer-play gate in `LIVE_TESTS.md`.

1. **Gate pace.** Is about 3 targets per 10 minutes fair for flush gold hidden in grass 11 to 25 blocks away, when the agent sees it only within about 12 blocks? Each find needs a coverage search. The best session so far made 2 per 10 minutes. Proposal: play 10 minutes yourself on this area with the same opening, scored by the same gate (the same `session` command with a human client, or the same RCON placement). If a human gets well above 3 at 854x480, the gate stands and the agent's search is the gap. If not, the gate or the area should change.
2. **A bigger client window.** The client renders 854x480 and the agent sees 640x360. Should the window be larger (1280x720 or 1920x1080) so pictures carry what a human sees? It is a client setting and a latency and cost trade-off (ADR-0019). A `--frame-size` flag was dropped: above 854x480 it only upscales.
3. **Area hazards and a re-survey.** Should the survey require each target to be visible from somewhere near the previous one? Should an area for this gate keep deep water and drops (ravines, caves) away from the waypoint chain, or is getting out of water and ravines part of what the gate should demand? Both change the evaluation. Water or drops ended or wrecked 5 of 8 sessions.
4. **`--announce-reach` and the headline.** The evaluator writes "You reached the gold block." to the agent's chat at each reach; the mind sees it as a chat event. It worked as built in `lp-careful-600-pilot-ar` (2 targets; the mind's notes counted both reaches). Does a result with it count for the headline, or only as "with reach announcement"? It feeds the evaluator's reach signal to the model. Until you say, report such sessions with the label.
5. **The reach rule: 2.5 or 3.5 blocks.** The server's reach is within 2.5 blocks of the gold's centre. Most early claims are about 3 blocks out. At 3.5 blocks the focused test's early claims fall from 2 to 0 (baseline) and from 5 to 2 (`done`), and reached rises from 21 to 26 and 24 to 28. A touch rule exists in the rescore tool (eye within 4.5 blocks of the block). Does a claim at 3 to 3.5 blocks count as reaching a 2x2 block?
6. **What `reflex.run` returns.** Reflex is the one supplied porcelain command (ADR-0042). Proposed: it reports how it ended (a hand-back with the controller's reason, expiry, cancellation), never a game outcome (ADR-0044).
7. **The height grid's `turn` text.** It gives the facing modulo 90 degrees (ADR-0030 approves it). Does it stay under "no absolute facing" (ADR-0042)?
8. #29: ask jump as its own question, or put a threshold on P(jump-forward).
9. #30: a confidence floor for instinct.
10. #31: the cruise review cadence (5 s).

## Next steps

The user changed direction on 2026-10-22: the agent becomes a programming agent (`PROGRAMMING_AGENT.md`, ADR-0042). The four steps planned before (the doorway A/B rerun, the input-continuity switch, landing the rescore tool, the longer-play gate sessions) are paused, not resumed by inertia. Their notes stay below and in `LIVE_TESTS.md` as evidence and as baselines.

In this order:

1. **The first slice** of `PROGRAMMING_AGENT.md`: the sandbox and broker on server-box, a thin SDK, the runtime with REPL and jobs, `llm.generate`, one trace per run, a short demonstration on a measured failure scene.
2. **Step baselines** for the crafting table and the stone pickaxe: the user plays each once; today's agent runs each 3 times with only a time cap. Live runs need a go-ahead.
3. **Move work onto server-box**: a tracked Linux client launcher, several sets in `tools/mc.sh`, liveeval there, secrets there (needs the user).

### Paused on 2026-10-22

The earlier plan, kept for when its runs are wanted as baselines. Not resumed by inertia.

1. **Rerun the doorway A/B (32 runs, on the M4).** Four arms, two passes, 90 s, suite `liveeval/suites/doorways.json` (`doorway` seeds 4, 0, 1 and 2): `careful-haiku-fix` and `cruise-decider-fix` (main, no search switches) against `careful-haiku-four` and `cruise-decider-four` (the same plus `--scan-hands-back 360 --look-around --search-guidance --reconsider-ends-turn`). The arm files are `liveeval/arms/doorway-ab/`. Run `python -m liveeval compare --suite liveeval/suites/doorways.json --arms liveeval/arms/doorway-ab/*.json --passes 2 --seconds 90 --retries 1 --out logs/compare/doorway-ab2/run.jsonl` from the main checkout, detached, with the stack up and no other agent playing. `compare` resumes on layout, pass and arm label, so the 4 finished runs in that file are kept. The first attempt used `logs/compare/doorway-ab2/supervise.py run`, which detaches the compare, runs `liveeval restore` at the end and writes the exit codes to `run.status.json` and a line to `LIVE_DONE.log`; it hard-codes paths of the M4 and lives under ignored `logs/`. Compare time to first move above 0.5 block, reached, and how many hand-backs the mind answered with a new instruction.
2. **Build the input-continuity switch** (design below). Evidence for it: the cruise water session and the pre-empted look-around (items 7 and 8).
3. **Land the radius rescore tool.** It exists only on the `claim-next` branch, in the worktree `/Users/USER/repos/projects/mc-agent-tampering-wt/claim-next` (the M4): `liveeval/rescore.py` and `liveeval/tests/test_rescore.py`, commits `de26cbaf9` and `96a280f48`. `python -m liveeval rescore RESULTS.jsonl ... [--radii 2.5 3.0 3.5]` rescores stored runs at other radii and at touch range from their server tick samples, and leaves out runs hurt by a rate limit as `report` does. Cherry-pick the two commits onto a branch from main. Checked on 2026-10-20: one conflict, in the subcommand list of `main()` in `liveeval/run.py` (add `rescore` to main's longer list, which has `survey` and `session`). The walk-off counts in the focused test came from a separate offline script, not this tool.
4. **Longer play gate sessions**, only once the area and gate questions above are settled: three 10-minute sessions and one 60-minute session per mode (careful Haiku and cruise Decider, Opus mind), each with `gate.passed`.

### Host: the rootful podman socket

On server-box the user `USER` is in the `podman` group, and `/run/podman/podman.sock` (`root:podman`, socket-activated) accepts that group. Any process running as `USER` outside a container can start a root container, so the sandbox's broker must not run with that group. Fix: a NixOS change by the user (remove `USER` from `podman`, or turn off the rootful socket). Something called the socket at 13:49 on 2026-10-22 (`GET /info` from `python-httpx`); the caller is not known.

### Input-continuity switch: design

Not built. The user paused the work on 2026-10-20; the branch `test/longer-play-drive-carry` has no commits of its own. The switch is `--drive-carries-over` (reducer config `driveCarriesOver`, manifest field `drive_carries_over`), off by default. A drive the agent chose survives a new instruction, a mode change and a look-around, until the next admitted action replaces it.

- **Carried only on three fence moves:** a new instruction and a mode change. Looks need no fence move. Only a drive that is admitted and running in the hold slot is carried.
- **Reducer:** the revoke ends the pulse slot but keeps the hold, and stamps the drive with the new fence (and, for a new instruction, the new instruction's `validUntil`). It first checks the acting mode, a game screen, owner movement and that an instruction exists. In `onInstruction` the instruction and owner are set before the revoke, so the check sees the final state. With the switch off, `revoke` gets no carried action and the effects are as today.
- **Input controller:** `stop(fence, reason, carry)` re-stamps the same running entry (same action id, so no new application and no new step) only if the carried fence equals the floor after `max()`; otherwise it ends it. The bridge revoke is unchanged and the lease loop presses again on its next renewal. A lease submit refused as a stale generation, because the generation moved meanwhile, is retried once under the new one. This cannot happen with the switch off.
- **Still ends the drive:** a stop or a null instruction, the instruction's expiry, a hand-back, any safety bump (visual, connection, operator, boot), instinct stalled, a movement failure and a GUI hand-off. A request made under an old fence is still refused as stale.
- **A look beside a drive:** with the switch on, a look and a drive of different paths do not end each other's slot; a stop still ends both. Admission: a running drive belongs to the instruction, so careful movement's look is not refused as `intervening-input` because of a carried instinct drive (a flag on `admit`, called from two sites in `reduce.ts`).
- **Look-around:** add `counters.controllerHolds` (hold actions on the world path other than stop). With the switch on, `runLookAround` compares `counters.action - counters.controllerHolds`, so instinct's new drives do not end it. Fence moves still end it. With it off, the old check stays.
- **Contract:** new text for `CONTROL_CONTRACT.md` (rules 1, 3 and 6, and "Not yet met"): a carried drive is re-stamped by the session into the new fence; it is never admitted under an older fence than any other reply would be, and every other revoke still ends it.
- **Also to update:** `agent-ts/README.md` (command line, switch list, test table), the `main.ts` usage text and flag text, `episode.ts` option, manifest and startup line, the `sim/harness.ts` option, and `AGENT_DESIGN.md` (safety and recovery).
- **Tests, red first:** reducer tests on the existing rig (carried through an instruction and a mode change; replaced by the next admitted action; ended by stop, expiry, hand-back and a safety bump; never applied after a safety bump; off equals old); a Hegel property over event sequences; a sim test of a look-around with a running drive that completes four turns with the switch on.
- **Open design questions:** is the brief flicker acceptable (a `release_all`, then a press again, up to one 100 ms refresh unless nudged), or should the carry skip the bridge revoke? A drive still `proposed` (not yet admitted) is not carried; it ends as today. The mind's own `move` or `interact` (a direct hold) replaces the drive; only a look is carried.
