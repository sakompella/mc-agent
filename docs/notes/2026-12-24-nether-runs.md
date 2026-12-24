# "Get to the Nether" runs (T14), 23 and 24 December 2026

This note covers every saved T14 run up to 00:10 PT on 24 December: how many attempts it took, where the time went and why the agents struggled. It was written from the logs only; no run was started or changed.

Times are minutes and seconds since the run started. Evidence comes from each run's `server.jsonl`, `run.json`, `trace.jsonl`, `session.sqlite` and bash logs, in the layout `docs/LOGS.md` describes.

## Runs

| Short name | Run id | Result | Deaths |
| --- | --- | --- | --- |
| Opus 1 | `20261223-220648-lamo_b-bench-T14-1-opus56-t14-s1` | in the Nether at 91:20 | 0 |
| Opus 2 | `20261223-220648-bench-T14-2-opus56-t14-s2` | time ran out | 19 |
| Sonnet 1 | `20261223-023915-lamo_b-bench-T14-1-sonnet56-t14-s1` | time ran out | 17 |
| Sonnet 2 | `20261223-023915-bench-T14-2-sonnet56-t14-s2` | time ran out | 14 |
| Setup check | `20261223-022025-bench-T14-1-portal-check` | in the Nether at 0:39 | 0 |

All four real runs used medium effort, a 2-hour cap, agent commit `55180b08` and no seeded knowledge. Seed 1 is world `t14-w1`; seed 2 is `t14-w2`. The setup check (Sonnet 5.6, low effort, 150 s cap) is not an attempt: the agent walked into a portal that was already lit.

## 1. Attempts

**Separate runs**

- Opus 5.6 medium: the first run on seed 1 succeeded. Both seeds started at the same moment, so that is 1 success in 2 runs. There are no earlier or failed Opus T14 runs. The two Opus runs lost to a model outage at 04:41 on 23 December were T13.
- Sonnet 5.6 medium: 0 successes in 2 runs.
- Both models: 1 success in 4 real runs.

**Tries inside the winning run (Opus 1)**

| Step | Tries | What happened |
| --- | --- | --- |
| Find lava | 1 staircase and 3 tunnels | The staircase reached bedrock at 30:44. The third tunnel met lava at 42:14. |
| Get water | 2 trips | First bucket at about 13:45. The water was lost at 49:36 and fetched again at 62:40. |
| Make obsidian | 10 starts of the casting program, 2 frame positions | It poured lava into dug holes and set it with water, so it needed no diamond pickaxe. The first obsidian was at 46:37. The first position was given up after two misplaced pours. The second was built from 83:08 to 91:10. |
| Mine misplaced obsidian | 1, failed | 79 s with a stone pickaxe and no result. |
| Light the portal | 1 | Lit at 91:17. |
| Enter | 1 | In the Nether 3 to 4 s later. |

## 2. Where the time went

### Milestones

| | Opus 1 | Opus 2 | Sonnet 1 | Sonnet 2 |
| --- | --- | --- | --- | --- |
| Stone Age | 2:49 | 2:37 | 2:38 | 2:40 |
| Stone pickaxe | 4:14 | 3:50 | 4:11 | 3:46 |
| First iron ore mined | 7:19 | 14:41 | 38:35 | 34:14 |
| First iron ingot | 11:33 | 81:22 | 41:07 | 53:58 |
| Two buckets and flint and steel (about) | 44:52 | 88:26 | 41:16 | 63:38 |
| Lava reached | 42:14 | 18:37, then 97:46 | never | 74:21, by falling in |
| Iron pickaxe | not needed | never | 74:05 | never |
| Obsidian | 46:37 | never | never | never |
| Nether | 91:20 | never | never | never |

Every run once held two buckets and flint and steel. Only Opus 1 kept them.

### Longest stretches without progress

**Opus 1**

- 49:36 to 75:25, 26 minutes: replacing one lost bucket of water. About 8 of those minutes went on finding its own tunnel again near bedrock.
- 16:05 to 42:14, 26 minutes: digging down and sideways to find lava. This was steady work, not a stall.
- 80:30 to 83:08: trying to mine the misplaced obsidian, then moving the frame.

**Opus 2**

- 19:05 to 79:19, 60 minutes: from the first death to having enough iron. This includes 9 deaths between 33:14 and 38:49.
- 103:51 to 120:00, 16 minutes: it had stopped trying.

**Sonnet 1**

- 4:11 to 38:35, 34 minutes: to the first iron, including 7 deaths between 13:21 and 15:56 and 3 minutes 20 seconds waiting on the death screen.
- 74:35 to 120:00, 45 minutes: no new iron after the death that cost it the iron pickaxe.

**Sonnet 2**

- 3:46 to 34:14, 30 minutes: to the first iron. Two walks took 6 minutes and found none.
- 87:30 to 120:00, 32 minutes: no block broken or placed. The iron program was waiting for health that could not come back.

## 3. Where each agent struggled, and why

### The agents' own mistakes

**Opus 1**

- 49:36, water lost. A pour missed (`cast l0 false`) and the program carried on, so the next scoop put lava in the water bucket. Agent: "the water bucket is in my inventory as a lava bucket instead". It had only one bucket of water, far from any source. After the second trip it dug a refill pool beside the portal, and lost water never cost a trip again.
- 80:18, a guess recorded as fact. It had marked a hole as dug without checking, and lava set in the doorway: "my assumption that it had been dug out was wrong".
- 65:30 to 73:40, lost near bedrock. Its helper sent moves the SDK refused and hid the error, so its step count was wrong. Its own summary: "the player stood still while my program counted steps upward".

**Opus 2**

- 19:05, first death. The state text said `ground lava 2 left`. It started an exploring program there and died in lava about 10 seconds later, losing raw iron and flint.
- 33:14 to 38:49, nine deaths going back for dropped items at night, mostly unarmed.
- 99:33, the decisive death. It was 2 blocks from lava with two buckets of water, flint and steel and a dug chamber. It poured the water, was washed into its own drain trench and drowned. The player had 9 of 10 air when the agent first saw it, and the agent's next reply took about 30 seconds.

**Sonnet 1**

- 8:45, sprint-jumped into a skeleton shaft and died at 9:19.
- 42:24, killed by a spider in the dark about a minute after making both buckets and the flint and steel. Four hits in 11 seconds; it was still working out what was attacking.
- 56:35, fell into a cave it had just noted ("drops of 8 or more deep nearby").
- 74:35, killed by a zombie 30 seconds after making the iron pickaxe.

**Sonnet 2**

- 16:56 and 37:41, creepers. The second cost it 6 iron and flint.
- 74:21, walked into lava while tunnelling, with both buckets and flint and steel. Its safety check was blind to lava because of a harness bug (below).
- 87:27, set a 10-minute timer and stopped looking. The log only repeated `resting 6`: the program waited for 18 health while hunger was too low to heal, with food in the inventory.

**Nights.** 37 of the 50 deaths fell in the dark part of the day, and 27 came within 2 minutes of the death before. The surface time at night was 25 minutes for Opus 2, 16 for Sonnet 1, 13 for Sonnet 2 and none for Opus 1.

### Harness and tool problems

**`around` never reports lava or water.** This is a bug.

- ADR-0052 says the read covers what can be seen in every direction and that its state line names water and lava. In 53 saved runs, 2,922 `around` lines name neither, while 1,270 `ground` lines in the same files name one.
- Likely cause: `AroundReader.kt` keeps only blocks that pass `isDrawn` (`LevelVoxels.kt`), which rejects blocks whose render shape is `INVISIBLE`. Minecraft's fluid blocks have that shape. I read the code but did not run a test.
- All four agents wrote lava searches or safety checks on `around`. Those checks could not fire. The height grid, crosshair and screenshots do show fluids.
- Sonnet 2's tunnel check looked for lava in `around` within 3 blocks, plus the crosshair on the floor ahead. It walked into lava at 74:21.
- Opus 2 tunnelled past the lava pool just before 97:30 and only found it by going back to look at a glow. It filed this as a papercut: "around omits plainly visible lava".

**After compaction, the agent's clock is about 10 minutes wrong.** This is also a bug.

- The summary says "Time left: 48 minutes 15 seconds", measured when the summary is written. The harness then puts it before the messages it kept, which are 10 to 12 minutes older. The agent adds the two and gets too early an end (`sandbox/src/compaction.ts`, `sandbox/src/main-loop/loop-compaction.ts`).
- All three runs that compacted made this mistake. Sonnet 2 never compacted and kept the right time.

| Run | What it believed | Actual time left |
| --- | --- | --- |
| Opus 1, on finishing at 91:20 | "roughly 19 minutes left" | 28:40 |
| Opus 2, at 102:48 | "About 6 minutes 40 seconds", so it stopped | 17:12 |
| Sonnet 1, at 98:27 | "about eight minutes", so it gave up | 21:33 |

- Opus 2 also rushed the portal under this false deadline. It had nothing left when it stopped, so the lost time alone probably did not cost it the Nether.
- Issue #306 already asks for the time left in the state text.

**Moves with a fractional duration are refused.** The SDK wants whole milliseconds. The error is clear, but agents' helpers often ignored it, so the player silently stood still. Opus 1 had 458 moves refused. Sonnet 1 lost about a minute of wood gathering at 21:00 (`walk undefined`). Opus 2 hit it once, at 1:59.

**Smaller problems**

- `bot.mine` could not finish a 62-second obsidian break. It ended `Busy`/`expired` after 79 s (Opus 1's papercut).
- The Sonnet runs lost model access near the end, with 404 and then 503 `auth_unavailable` errors: Sonnet 1 from 101:00, Sonnet 2 from 112:36. `run.json` counts 1,139 s and 444 s. Both had already given up, so it did not change the results.
- Agents waited by running `sleep` for about 3 seconds at a time: 302 of 573 tool calls in Opus 1, 382 of 752 in Opus 2, 313 of 1,040 in Sonnet 1 and 131 of 604 in Sonnet 2.
- Sonnet 1's automatic respawn failed four times (`StaleCommand`, `ApplicationUnknown`).
- No run had a client outage, a rate-limit wait or a long control loss.

## 4. What Opus did that Sonnet did not

These are observations from two runs per model, not conclusions. Opus 2 did as badly as the Sonnet runs for its first 75 minutes, so the world and the first death may matter as much as the model.

- Opus 1 went underground at 3:48 and never came back to the surface. The other three were all on the surface at night.
- Opus 1 found iron at 7:19, in a flooded cave beside its staircase. That was partly luck: Sonnet 1 had the same world and dug elsewhere.
- Opus 1 wrote its portal program at 5:43, before it had iron. Both Opus runs reached the point of building a portal chamber beside lava. Neither Sonnet run did; Sonnet 2's casting program never ran.
- Opus 1 changed its plan around mistakes: the misplaced obsidian became part of the frame.
- Sonnet restarted the same chain of programs after each death and often waited on it. Sonnet 2 let its wood program run through 7 deaths in 5 minutes at night (75:01 to 79:54), reasoning that "dying costs nothing".
- Opus took longer per turn (median 5.4 to 6.2 s, against 1.9 to 2.0 s) and used fewer turns (273 and 413, against 814 and 633).

## 5. Changes most likely to help

All three change what the agent sees or how the task is played, so they are the maintainer's call. Runs after any of them should not be compared directly with these four. Make them between eval stages, not during one.

1. **Make `around` report water and lava.** *Changes what the player sees.* It restores what ADR-0052 already describes. Add a test with a fluid in view.
2. **Give the right time after compaction.** *Changes what the agent is told.* State the time the summary was written and when the run ends on the same clock as the message stamps, for example "written at 1:11:45 elapsed; the run ends at 2:00:00". Showing the time left in the state text (#306) would also fix it.
3. **Protect respawns on T14.** *Changes the task and its scores.* The run spec already has `play.respawn_protection_s` (up to 60 s, off by default), so this needs no code. It targets the clusters of deaths at spawn (#310). It would not have saved the kits lost underground.

Also worth doing: have the SDK round fractional durations. It changes neither what the player sees nor the scoring rules, but it does change the SDK the agent uses, so it should wait for a break between stages too.

## Limits of this note

- Times marked "about" come from the first message that shows the item, which can lag by some seconds.
- "Night" is estimated as 10:48 to 19:42 of each 20-minute day, from the run's start at sunrise.
- The agents' reasoning is quoted from their saved thinking summaries, which may leave things out.
