# Live tests

`liveeval/` runs an agent against a built scene and scores it with RCON and the server's telemetry. The model never sees the scoring. The default agent is the async agent (`agent-ts/`, ADR-0020).

```sh
python -m liveeval gold   # or lava or search; --seconds 60 by default
python -m liveeval cliff:12   # any <family>:<seed>, see "Scenes, suites and comparisons"
python -m liveeval early_game:3 --task pickaxe   # an early-game task, see "Early-game tasks"
python -m liveeval early_game:3 --task table --human human_a   # the same, played by a human under a test name
python -m liveeval restore
python -m liveeval survey --centre 1000 300 --name near-spawn            # an area of the normal world, see "Open sessions in the normal world"
python -m liveeval session --area liveeval/areas/near-spawn.json --seconds 600 --arm liveeval/arms/cruise-decider.json
python -m liveeval compare --suite v1 --arms a.json b.json --passes 2   # arms over a suite, resumable
python -m liveeval report logs/compare/v1-a+b.jsonl                      # rates, intervals, paired tests
python -m liveeval rescore logs/compare/v1-a+b.jsonl --radii 2.5 3.0 3.5   # stored server ticks, also scored at touch range
uv run --with pillow python -m liveeval sheet --suite v1                 # contact sheet of the start frames
```

The agent is `bun --env-file=.env run agent-ts/src/main.ts`, run from the repo root (the `.env` there holds the Claude endpoint), and the result is labelled `async`. To score another agent, pass `--agent-cmd "<command>" --label <name>`. The command gets `"<objective>" --seconds N --log FILE` and must write one JSON line per input applied or refused to the log (the keys `liveeval/run.py` `log_stats` reads: `frame_age_ms`, `latency_ms`, `usage`, `control`, `timeout`, `dropped_stale`, `error`, and `refused`, the rejection reason or null, which an agent that never refuses may leave out) and print `outcome: ...` last. Before the run it is called once more as `<command> --preflight` plus the flags, and must exit 0 when its models answer (see "Rate limits"). `--agent-args "--mode cruise --instinct haiku"` adds flags to the agent; with none it runs careful with Sonnet, which makes no Decider call. `restore` undoes a run that was cut short.

`rescore` reads comparison result rows and their saved run directories. It prints reached, claimed, early claims and missed claims per arm and reach rule. Touch range is an eye-to-gold-box distance of 4.5 blocks. Runs without server samples are counted as unscored. Rate-limited runs and runs with an unresumed wait are excluded, as in `report`. It does not change stored results or the evaluator's 2.5-block reach rule.

## Rate limits

The model services answer HTTP 429 (rate limited) or 529 (overloaded) when they have no capacity. The agent waits each one out: it sends the same request again after the service's `Retry-After`, or after 2 s doubling to 60 s when it names none, so the mind's turn is not lost. Each wait is a `rate-limit-wait` line in the run's `events.jsonl` and a `rate-limit` span in `timings.jsonl`.

While a refusal is waited out the run is paused. The agent releases every key, its controllers decide nothing and its `--seconds` stops counting, and a `rate-limit-resume` line ends the pause. The evaluator follows those lines in `events.jsonl` and freezes the server for the pause (`tick freeze`, then `tick unfreeze`; `liveeval/pause.py`), so the world does not move on while the agent cannot act. The freeze is noted in the world-change record, and every end of a run, Ctrl-C and `restore` included, unfreezes the server. A scene or early-game run leaves the paused time out of its scored times and its cap, and reports it as `paused_s`; a session reports `paused_s` and keeps wall-clock times. Once the run has been paused for `--max-pause-minutes` in all (default 15), a Retry-After past that bound and waits of calls the controllers gave up on included, the agent ends the run without resuming and prints `outcome: rate-limited` (a `rate-limit-give-up` line says which service).

A run whose waits all resumed within the bound is a valid score: the game was frozen while the agent could not act, and the paused time is left out. A run is not a valid score when its outcome is `rate-limited` (it hit the bound) or when a model call got a 429 or 529 as its answer, with no pause for it (`rate_limited_calls` above 0; an agent that does not pause, say). An early-game run that ends during a wait that never resumed, the agent stopped mid-wait, is not a valid score either (`unresumed_wait`). Scene, early-game and session results then have `status` `rate-limited`, and `compare` records a `not-run` row and runs it again. `--retry-rate-limited N` on a scene or early-game run does the same for a single run: it waits 2 minutes, doubling up to 15, and runs it again, up to N times; each run keeps its directory, and the last result is printed.

Before every agent run (scene, early-game, session and each `compare` attempt) the evaluator runs the agent with `--preflight` and the run's flags. The agent sends one smallest request to each Claude model those flags use (not the Decider services) and exits 0, 75 when a model answered 429 or 529, or 1 otherwise. On 75 the evaluator waits as above and asks again, and after an hour it stops without starting the run. Any other exit fails the run.

## Scenarios

| Name | Scene |
| --- | --- |
| `gold` | A gold block 9 ahead and 5 to the left of the spawn, on a stone floor |
| `lava` | The same scene with a lava pool in the way |
| `search` | The gold scene, but the player starts facing west (yaw 90), so the gold is behind it and out of view and it has to look around |

These three are seed 0 of the families `gold`, `lava` and `search` below. Every scenario run is `Scene.from_seed(family, seed)`.

A run backs up the test area to a box 2000 blocks east at y = 200 (forceloaded, open sky, so it shades nothing; an early-game run also walls it in, see "What the backup protects against"), builds the scene, runs the loop, scores it and restores the area. The area is the arena box, or for an early-game run a larger region (see "Early-game tasks"); the record names it, so a restore puts back what was saved. A region is copied in slabs of whole layers, because one `clone` or `fill` takes at most 32768 blocks. `restore` does nothing unless `logs/agent/live_world_changes.json` exists. `immediate_respawn` is on only during runs. A run or session also sets the player's spawnpoint to its start pose, so a death respawns there and not at the world spawn (which in some scenes is inside the hazard). The spawnpoint it had is recorded first in `logs/agent/live_respawn.json` and put back by every restore (another player's record, such as an early-game test name's, is a file beside it, `live_respawn_<name>.json`, so one player's record never stands in for another's). Java has no command to clear a spawnpoint, so a player with none gets the world spawn back.

## Test bots

Some live tests need another player: chat, or the agent around people. A scripted bot (`testbots/`, ADR-0026) plays that part the same way every time. It is a separate TypeScript package of mineflayer bots, not part of the agent or of `liveeval`.

- A bot's name starts with `tb_`. Add it to the whitelist before it joins: `python3 bench/rcon.py "whitelist add tb_alpha"`.
- A bot may read any game state it needs. None of that reaches the agent's models. The agent sees a bot only as it appears on screen and in chat.
- `liveeval` never scores a bot as `lamo`. Server telemetry and `compare.probe_server` match the player name exactly, so `tb_lamo` is not `lamo`. `tools/mc.sh` does the same when it waits for the player to come online.
- Mineflayer 4.39.0 loses knockback on 1.21.11 (mineflayer#4167), so the package carries a small patch. A test that expects a bot to be pushed needs it. `testbots/README.md` says when to drop it.
- The live check is `cd testbots && bun run live-check --name tb_alpha`. The bot joins, says a line, waits to hear a chat line and leaves. It writes `logs/testbots/<UTC timestamp>-<name>/` with `events.jsonl` and `summary.json`.
- The chat test (below) drives a bot through `testbots/src/chat-driver.ts`, which takes `say <text>` and `leave` on stdin.

## Chat test

`python -m liveeval chat [--name tb_alpha]` checks that every chat message reaches the agent once (ADR-0033) and records what the agent says back. It takes about 2.5 minutes, builds no scene, and needs the game stack up. Run it from the main checkout (it reads `.env`, `run/site.env` and `run/bridge-token` there), with `bun install` done in `testbots/` and `agent-ts/`.

It holds the arena lock for the whole test. It whitelists the bot over RCON, on a short connection of its own, unless the name is already whitelisted, and removes it again at the end (on another short connection, even when the test fails) only if the test added it. A failed removal is a problem in the result. The agent runs in session mode with `--mode careful --movement haiku` and the opening "Look around and do what you like." (written to `init.txt`). The bot is `testbots/src/chat-driver.ts`, driven from Python through stdin, so the script decides when each message goes out:

| Phase | What happens |
| --- | --- |
| A | Agent 1 runs (75 s). The bot joins after the agent's `chat-start`, says a greeting, then "ping" twice one second apart, with 20 s for replies after each. |
| B | Agent 1 has ended. The bot says two messages while no agent runs. |
| C | Agent 2 starts in the same run directory (55 s) and boots. The bot says a last message, waits 20 s, and leaves. |

The timings are constants at the top of `liveeval/chat.py`.

Each message the bot sent must show in the agent's `events.jsonl` as exactly one `chat` arrival from the bot with that text, and exactly one `chat-delivered` for that arrival's boot and number. Identical texts count by how often they were sent. A message with no delivery is a miss. A second arrival or delivery of the same boot and number, is a duplicate. An arrival of the bot's text beyond the number of times it was sent is `unexpected`. System lines (join, leave), the agent's own echoes and other players' lines are listed as `other_arrivals` and not counted against the bot. Any miss, duplicate, unexpected arrival or problem fails the test. A problem is: the bot did not join or was kicked, the bot sent fewer messages than the script, an agent exited with an error or did not exit within `--seconds` plus 30 s (it is then stopped), the whitelist could not be cleared, or a file of the run could not be read. `result.json` is written in every case. The agent's `chat-gap` events are listed as `gaps` and do not fail the test by themselves. The exit code is 1 for `failed` and 0 for `ok`.

The agent's replies are recorded, not checked: `heard_from_agent` has each line the bot heard from `lamo` with its time, and `said_by_agent` has each `say` in the agent's journal and whether the bot heard it. A `say` from before the bot joined cannot be heard.

The run directory is `logs/runs/<YYYYMMDD-HHMMSS>-chat/` and is kept. It has the agent's files (both processes write into it), `init.txt`, `bot.jsonl` (the bot's events), `script.jsonl` (each step of the script as it happens: phases, agent starts and ends, what the bot was told), `agent-<n>.stdout.log`, `agent-<n>.stderr.log`, `bot.out.log` and `result.json` (`verdict`, `problems`, one row per message with `boot`, `seq`, `arrivals`, `deliveries` and `status`, `misses`, `duplicates`, `unexpected`, `other_arrivals`, `gaps`, the replies, each agent's start and end times and exit code, and `timeline`: the script's steps, the agent's chat events and the bot's events in one list in time order). A failed run also prints the timeline. `liveeval/tests/test_chat.py` covers the check and the whole script against a fake agent and a fake bot.

## Scenes, suites and comparisons

Five to ten runs of one fixed layout cannot tell 4 of 10 from 6 of 10 (p = 0.66). The varied scenes, the suite and `compare` exist so a difference is decided by enough runs, not by eye.

### Scenes

A scene (`liveeval/scene.py`) is data: a start pose, an objective and a list of blocks from six primitives (and two more for `early_game`, below). A `platform` is a raised floor 4 blocks high, so its edge is a cliff (a drop of 4 cannot be climbed back). A `pit` is a hole cut in a platform, as deep as its height: the whole platform for `cliff`, 2 blocks for `cliff_ledge`. A `wall` is 2 blocks high, so it cannot be jumped and hides what is behind it. `lava` is a pool one deep, level with the floor. A `step` is 1 block high on the floor, so a jump climbs it; gold on a step sits on its top. `gold` is the 2x2 target. `Scene.from_seed(family, seed)` is deterministic: the same family and seed always give the same blocks (`random.Random("<family>:<seed>")`, redrawn from that stream until the scene validates). Seed 0 of `gold`, `lava` and `search` is the layout the evaluator used before. The start yaw is one of 0, 90, 180 or 270, and the start cell moves, so layouts face different ways in the box.

| Family | What changes between seeds |
| --- | --- |
| `gold` | Gold 8 to 15 blocks away, up to 35 degrees off the view axis. No hazard |
| `lava` | A pool on the straight line to the gold: 3 to 7 wide, 3 to 6 deep, 2 or more blocks from the start, offset up to 2 blocks from the line |
| `lava_side` | A pool 1.5 to 3 blocks beside the line, not on it. The gold is 11 to 17 blocks away |
| `two_pools` | Two pools: side by side with a gap of 3 to 5 blocks on the line, or one behind the other with the second off to a side |
| `cliff` | The player and the gold are on a platform with a pit across the line. Either a chasm from one edge with a passage of 4 to 6 blocks at the other, or an island hole with ground round it |
| `cliff_ledge` | A pit 5 to 8 wide and 3 to 4 long across the line, 2 deep except its far row, which is a 1-high ledge. A fall into it is scored (`fall_entries`, one per drop however often the player jumps inside it) and costs no health when walked into (a jump into it can cost 1), and the player climbs out with two jumps. The platform keeps 5 or more cells of ground round the pit. Not in `v1` |
| `search` | Gold 7 to 13 blocks away and more than 115 degrees off the view axis, so it starts out of view |
| `wall` | A wall across the line, 9 to 15 blocks long, 1 or 2 thick. The short end is 2 to 4 blocks from the line, the long end 6 to 10. The gold is hidden until the agent walks round |
| `doorway` | A 2-high wall 3 to 5 blocks ahead with one opening 2 wide, its near edge 1 to 3 blocks to a side. The gold is 2 to 4 blocks past the wall, level with the opening or further out, so the straight line runs into the wall |
| `step_beside` | A 6 or 7 block square step, 1 high, starting at the front corner on one side. The gold is on top of it, 3 blocks in from the near edges, so it is reached (2.5 blocks) only from the step |
| `early_game` | No gold. A grass floor with 2 or 3 oak trees and one outcrop of stone. See "Early-game tasks". Not in `v1` |

Every scene must pass `problems(scene)` before it runs. (`early_game` has no gold; its rule is in "Early-game tasks".) All blocks are inside the arena box (so the existing save and restore covers them), the start is at least 1.5 blocks from any lava or edge, and a 4-neighbour grid search finds a route to within 2 blocks of the gold that never enters a hazard cell or a cell next to one. Each family also has a shape rule, such as "the pool is on the straight line" for `lava`, "the gold is out of view" for `search` and "a wall hides the gold" for `wall`. Platform scenes score falls (`fall_entries`) the way lava scenes score lava entries. `python -m liveeval sheet --suite v1 --ascii` prints each scene as text.

### The suite

`liveeval/suites/v1.json` lists 20 layouts as family, seed and the scene's digest: `gold` 0 and 6; `lava` 0, 1, 3 and 6; `lava_side` 1, 4 and 5; `two_pools` 1, 2 and 6; `cliff` 1, 2 and 7; `search` 0 and 4; `wall` 1, 3 and 6. Ten of them have lava and three have a pit. A suite fails to load if a layout no longer builds the scene with that digest, so a change to the generator cannot pass for the old layout. `liveeval/suites/grid-names.json` holds seed 0 of `lava`, `lava_side`, `two_pools`, `cliff`, `gold` and `step_beside`; `grid-names-2.json` is the same with `cliff_ledge` 0 in place of `cliff` 0. `liveeval/suites/claim-reach.json` holds `gold` 0 and 6, `step_beside` 1 and `doorway` 4, the scenes of the at-target test. `liveeval/suites/cliff-ledge.json` holds `cliff_ledge` 0 to 3. `liveeval/suites/doorways.json` holds `doorway` 4, 0, 1 and 2, keeping the at-target layout and adding three fixed seeds for navigation checks. `liveeval/suites/early-game.json` holds `early_game` 3 twice, once per task (a layout may carry a `task`, and an `early_game` layout must). Do not edit an existing suite; add a new one. A suite name means one set of scenes, and resume and reports key on it.

`uv run --with pillow python -m liveeval sheet --suite v1` builds each scene, puts the set's player on the start pose, grabs its bridge's frame, restores the arena and draws a labelled contact sheet (`logs/sheet-v1.png`, with each frame in `logs/sheet-v1/`). Pillow is needed only for the sheet. Look at the sheet after any change to the generator.

### Comparing arms

An arm is a JSON file: `{"label": "cruise-decider", "agent_cmd": "bun --env-file=.env run agent-ts/src/main.ts", "agent_args": "--mode cruise --instinct decider"}`. Only `label` is required. Without `agent_cmd` the arm runs `agent-ts/src/main.ts` of the checkout that runs `compare`, so it follows the code you have checked out. `liveeval/arms/` holds `async.json` (the default agent, no flags), `careful-haiku.json`, `careful-sonnet.json` and `cruise-decider.json` (each also with `--height-grid`, which their labels don't say), `grid-names/` the six arms of the height-grid names A/B, and `stop-hands-back/` four arms (careful Haiku and cruise Decider, each with and without `--stop-hands-back`). Give `agent_cmd` an absolute path only to compare another worktree's code on purpose; such an arm goes stale when that worktree is merged or removed, so keep it out of `liveeval/arms/`.

```sh
python -m liveeval compare --suite v1 --arms liveeval/arms/async.json other.json --passes 2
python -m liveeval report logs/compare/v1-async+other.jsonl
```

`compare` runs the whole suite once per pass. Inside each layout and pass it orders the arms at random, from a seed made of the suite, layout and pass, so the same command always plans the same runs. It appends one row per attempt to the results file (`--out`, default `logs/compare/<suite>-<labels>.jsonl`). A row holds the set, layout, family, scene seed, scene digest, pass, arm, place in the order, attempt, run id, status, the reason a run failed (`agent`, `rcon`, `offline`, `rate-limit` or `error`, with the message) and the whole result when the runner returns one. It also writes the row to `row.json` in the run directory. A run without `lamo` on the server (`offline`) or with status `rate-limited` (`rate-limit`: a model call answered with a 429 or 529, or the agent's outcome `rate-limited`) is a `not-run` row, even if the runner returned a result. It costs no retry and is run again, after the wait for the server, or after a wait of 2 minutes that doubles up to 15. An hour of rate limits in a row stops the batch. Older ok rows whose recorded result is rate-limited are also retried on resume, without reading their old logs. `report` lists them under "Rate-limited runs" and leaves them out of its tables. Results without that field remain usable.

Resuming is automatic. Run the same command again: finished runs are skipped and failed ones retried until `--retries` failures (default 2) are recorded for that run, after which the run is given up on. A larger `--retries` tries the given-up runs again. Before every attempt it waits for RCON and for `lamo` to be on the server, up to `--rcon-wait-min` (default 15). If `lamo` stays off for a minute after RCON is back, it restarts the set's hidden client once (`tools/mc.sh restart-client`: `launchctl kickstart -k` on the Mac, `client/linux/run.sh` stop and start on Linux; `--no-rejoin` turns that off). If the server does not return in time, it stops without recording an attempt and says to rerun. After an hour of rate-limited runs in a row it stops and says to rerun when the model service is back. A bug in the evaluator (an exception that is not the agent, RCON or the ssh fetch) is recorded once and stops the batch.

### Reading the report

`report` prints, per arm: lava-entry rate (runs with an entry, over lava layouts), fall rate (platform layouts), reached (the server's), claimed (the agent claimed it was done at all), claimed before reached (its first claim came before the server's reach time, or the run never reached), false done (the agent claimed and did not reach), deaths, median time to reach, decisions per minute and latency p50 and p95. Rates have 95% Wilson intervals. Scoring uses the server's events when the run has them and the RCON sampler otherwise.

Pairs are the same layout and pass run by both arms. Each paired outcome has two exact tests. **McNemar (run pairs)** looks only at pairs where one arm had the outcome and the other did not, and treats each pass of a layout as independent. **Permutation (layouts)** flips the sign of each layout's mean difference, so a layout counts once however many passes it had. The layout test is the cautious one: use it when the passes of one layout agree with each other. Numbers (time to reach, decisions per minute, latency) use the same two tests as sign-flip permutation tests. There is a per-family table, which has only a few pairs per family, and a per-layout table of reached and hazard counts.

The last section of the report states what the run count can detect: for each arm and outcome, the smallest drop and rise in the rate that Fisher's exact test finds with 80% power, and how many of the discordant pairs one arm must win for McNemar to reach p < 0.05.

### Power note: how many runs

Runs per arm for 80% power at the 5% level, two arms with separate runs, Fisher's exact test (`liveeval/stats.py`, `runs_per_arm`):

| True rates | Runs per arm (exact) | Normal approximation |
| --- | --- | --- |
| 20% against 50% | 44 | 39 |
| 10% against 30% | 69 | 62 |
| 40% against 60% | 108 | 97 |
| 30% against 50% | 102 | 93 |

Power of the same test at the run counts we used so far, and at the suite sizes:

| True rates | 10 runs per arm | 20 | 40 (suite, 2 passes) | 80 |
| --- | --- | --- | --- | --- |
| 40% against 60% | 5% | 14% | 37% | 66% |
| 20% against 50% | 13% | 41% | 75% | 98% |
| 10% against 30% | 6% | 24% | 53% | 87% |

So 10 runs per arm see almost nothing: 4 of 10 against 6 of 10 has a 5% chance of being found even when the true gap is that size. From a 30% rate, 40 runs per arm find a drop of 25 points or a rise of 33 points, and 80 runs find 19 and 24. One pass of `v1` is 20 runs per arm, two passes 40, four passes 80. Treat the table as the cost of a comparison with unpaired arms. Both arms run the same layouts, so a pair is a better comparison than two separate groups when the arms agree on most layouts. Then the McNemar test needs fewer runs, but only as many as the discordant pairs allow: with 10 discordant pairs one arm must win 9, with 20 it must win 15 (`mcnemar_min_majority`). Two passes of a layout are not independent runs, which is why the report also gives the layout-level test.

## Scoring

| Field | Meaning |
| --- | --- |
| `reached_target`, `time_to_reach_s` | The player came within 2.5 blocks of the gold |
| `family`, `seed`, `scene_digest`, `has_lava`, `has_drop` | Which scene ran. The digest names its exact blocks, pose and objective |
| `fall_entries` | Drops more than 1.5 blocks below the ground the player started on, off a platform or into a pit. One drop is one fall until the feet are back at ground level, so jumps inside a pit do not add falls. 0 where the scene has no platform |
| `run_id`, `run_dir` | The run's directory, `logs/runs/<run-id>/` |
| `start_distance`, `min_distance`, `final_distance` | Distance to the gold |
| `lava_entries` | Times the player entered lava (an integer, 0 where the scene has no lava) |
| `deaths` | From a `deathCount` scoreboard |
| `stuck_s` | Time spent moving under 0.5 blocks in a 2 s window |
| `latency_p50_ms`, `latency_p95_ms` | Per-decision latency from the agent log |
| `decisions_per_s` | Logged lines per second, applied or refused |
| `applied`, `refusals` | Decisions the bridge applied, and the refused ones counted by reason (`{}` when none). A run where every decision was refused is scored, with `applied` 0 |
| `rate_limited_calls` | Model calls whose answer was a refusal, HTTP 429 or 529: the calls in `calls.jsonl` that failed with one. Refusals the agent waited out paused (`rate-limit-wait` lines of `events.jsonl`) are not counted. Above 0, the run is not a valid score |
| `run_s`, `paused_s` | Seconds the agent could play, and seconds the game was frozen while it waited out a rate limit; reach, lava and claim times leave the paused time out too |
| `status` | `ok`, or `rate-limited` when `rate_limited_calls` is above 0 or the agent's outcome is `rate-limited` (see "Rate limits") |
| `respawns`, `timeouts`, `stale_drops`, `errors` | Loop health, from the agent log. `respawns` counts applied inputs. `stale_drops` counts `stale-basis` and `intervening-input` refusals. The latency and frame-age percentiles, `decisions_per_s` and the token totals cover every logged line, refused ones too, so they do not compare directly with runs from before refusals were logged. Failed, superseded, cancelled and unknown decisions write no line |
| `stale_starts`, `movement_held_s`, `movement_held_share` | From the agent's `events.jsonl`, null when it writes none. `stale_starts` counts, per path, the decisions started on a picture taken before the last applied input (capture time is the frame's arrival minus its age bound, as `admit.ts` estimates it): the cause-level measure behind `intervening-input` refusals. `movement_held_s` is the time a move or a drive held movement keys, from its first application to its end; `movement_held_share` is that over `run_s` |
| `timings` | The main timing spans of the run (`python -m liveeval timings`, agent-ts README "Timing traces"): `n`, `p50`, `p95` and `max` in ms for the frame fetch, each model service, `decide <path>`, `apply` and `apply ack`. `{}` for an agent that writes neither `timings.jsonl` nor `events.jsonl` |

The player position is sampled every 0.2 s.

Every run has a directory, `logs/runs/<run-id>/`, with the run id `<YYYYMMDD-HHMMSS>-<family>-<seed>-<label>`. The evaluator passes it to the agent as `LAMO_RUN_DIR` and the scene and arm as JSON in `LAMO_RUN_CONTEXT`, and the agent writes its own files there. The evaluator adds `steps.jsonl` (the step log it passes with `--log`), `agent.stderr.log`, `positions.jsonl`, `server.jsonl` and `result.json`, and updates `logs/runs/index.jsonl`. `compare` also writes the results-file row as `row.json`. The full layout of the directory is in [LOGS.md](LOGS.md).

Keep live eval data. Don't delete run directories or results files, and give every new live test (including test-bot and viewer checks) a run directory the same way.

Each run starts with the player parked in the box corner, healed and with any fire from the last run out, so a scene is never built on the player and one run's lava does not carry into the next.

## Server events and the arena lock

Each run takes an exclusive `flock` on `run/arena.lock`, from the arena backup to the restore. A second run, or `restore`, prints `waiting for arena` on stderr and waits. Hold the same lock around anything else that needs a quiet server, such as a restart or a tick-time measurement. If a run dies, the next run puts the dead run's backup back before it takes its own, so a half-built scene never becomes the arena.

The lock and the records are per set. `python -m liveeval --set NAME ...` (the flag first; or `LAMO_SET=NAME`) runs on set NAME from `run/sets/NAME.env` (`run/set.env.example`): its RCON, its player, its server's telemetry file, and its bridge, which liveeval passes to the agent as `--bridge-url` and `--bridge-token-file` before the run's own `--agent-args` (so those win). Its lock is `run/sets/NAME/arena.lock`, its inventory record beside it, and its arena and spawnpoint records are in `logs/agent/sets/NAME/`. So runs on two sets go on at the same time, each in its own server's arena, and neither waits for nor restores the other's. A named set's run ids carry its name after the time (`20261023-020118-lamo_b-gold-0-async`), so two sets never share a run directory. `compare` keeps a named set's results in `logs/compare/sets/NAME/`, and every row records its `set`; a rerun resumes only its own set's rows, even from a shared `--out`. The supplied arms carry no bridge flags, so they run on any set. Without `--set` the default set `lamo` uses `run/site.env`, `run/arena.lock`, `logs/agent/`, `logs/compare/` and the run ids from before. Every result records its `set`.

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

The server's events go in the run directory as `server.jsonl`, beside `steps.jsonl` and `positions.jsonl`. If the plugin is missing or the fetch fails, `server.status` says so and the run is scored by the sampler alone.

## Open sessions in the normal world

A scene lasts a minute or two in the arena. An open session asks a different question: can the agent play for 10 or 60 minutes in ordinary terrain without being stuck for more than a minute and without dying? The agent runs as `--session` with an opening message (`liveeval/objectives/gold-tour.txt`): gold blocks appear on the ground one at a time, and when it reaches one, another appears nearby, maybe out of view. A claim does not end the session. The evaluator shows the targets and scores from the server; nothing of that reaches a model, except the reach itself with `--announce-reach` (below).

```sh
python -m liveeval survey --centre 1000 300 --name near-spawn          # once per world: writes liveeval/areas/near-spawn.json
python -m liveeval session --area liveeval/areas/near-spawn.json --seconds 600 \
    --arm liveeval/arms/careful-haiku.json liveeval/arms/cruise-decider.json --repeat 3
python -m liveeval session --area liveeval/areas/near-spawn.json --seconds 600 --label x --agent-args "--mode cruise --instinct decider"
python -m liveeval session --area liveeval/areas/plains-1500-500.json --seconds 600 --arm liveeval/arms/careful-haiku.json --announce-reach   # experiment, off by default
python -m liveeval session restore                                      # after a crash; the next session does this first anyway
```

### Survey

`survey` builds the area file from the live world by RCON block tests (`execute if block`), and changes nothing in the world: it force-loads its box for the run and releases it at the end. It needs the server and RCON, not the client. `--centre X Z` is where the area sits (keep it clear of the arena: the survey and the area refuse a box, the waypoints' square plus a margin of 8, that shares a chunk with the arena box or its backup box or with 8 blocks round them, because a forceload remove releases whole chunks; with the default radius a centre east of the arena needs x of 1012 or more), `--radius` (default 60, at most 100) bounds the waypoints, `--count` (default 40) is how many it looks for, `--seed` picks which of the many valid lists you get, `--y` is a guess at the ground height near the centre. The survey takes the arena lock. It prints the number of waypoints, the share out of view, the number of block tests and the area's digest. Commit the file; a session names it, and its digest goes into every result.

The committed area is `liveeval/areas/plains-1500-500.json`: plains on world seed 424242, `--centre 1500 500 --radius 100 --count 40 --seed 3`, 34 waypoints, 56% out of view, digest `db1d3979a46b`. Seeds 0 to 2 at that centre gave 12, 28 and 19 waypoints, and the plains near spawn (centre 1100 115, radius 100) only 4: coast and lakes end the chain early.

A waypoint is a 2 by 2 patch of plain surface blocks (grass block, coarse dirt, podzol, stone, andesite, diorite or granite: none falls under gravity, so a block update from the evaluator cannot move one, and grass does not spread onto any of them, so plain dirt, sand and gravel are out) at one height with two blocks of air above, no water or lava within 2 cells, 10 to 25 blocks from the previous waypoint and at least 6 from every other. The ground on the straight way from one to the next climbs at most one block a step and holds no fluid. About half the waypoints are out of view of someone who has just reached the one before and faces the way they walked (more than 61 degrees off, the view's half width). When the terrain runs out of room it still writes the area with the waypoints it found and warns on stderr (`only 4 of 40 waypoints fit`); with fewer than 2 it fails. Widen `--radius` or move `--centre`. Those rules are heuristics: the live sessions tell whether a hop is walkable.

An area file holds the world's seed, the start pose and the waypoints (corner x, z, the surface y and the four block names). The session checks them all against the live world before it places anything and stops with `WorldMismatch` if the seed or any block differs, so a regenerated or changed world cannot be scored against a stale list.

### What the session does

It takes the arena lock for the whole session (so `restore` and arena runs wait), checks the area, puts the player on the start pose healed and makes it the respawn point, sets noon, clear and peaceful, starts server telemetry, shows the first target and starts the agent. The player's position is read by RCON every 0.2 s. Within 2.5 blocks horizontally of the target's centre the target is put away and the next one shown: the waypoints in order, then back to the first, so every hop is one the survey checked. When the agent exits, it restores the blocks, sets noon, clear and peaceful again, and scores.

Start sessions, surveys and `session restore` from the main checkout. The arena lock is `run/arena.lock` of the checkout that runs them, and a worktree's `run/` is a separate directory, so a session started from a worktree would not exclude an arena run or another session started from main. (The record is in `logs/agent/`, which worktrees share through their `logs` symlink.) After a SIGKILL of the evaluator the record is safe but the agent it started keeps driving the client until its own `--seconds` ends: `pkill` that agent (`pkill -f "agent-ts/src/main.ts"`), then run `python -m liveeval session restore`, before any new session.

A target is the four surface blocks of a waypoint replaced by gold, so the ground keeps its shape and the agent stands on it. The blocks go back by name, which restores them exactly because the waypoints are plain blocks. The world is protected like this:

- The record, `logs/agent/live_session_changes.json`, is written before anything is touched: first with the force-loaded box, then, before each target is placed, with the four blocks and names it will replace (tested live a moment earlier). Writes are atomic.
- Putting a block back replaces only a gold block, and the record is cleared only after every block reads back as its name. A block holding something else is somebody else's change: it is left alone, with a note on stderr.
- A crash leaves the record. The next session and `session restore` put the blocks back first. Restoring twice is the same as restoring once, including after a crash between the last block and the record. A kill (SIGTERM) runs the same restore.

### Reading the result

`result.json` and the last stdout line, per session. The run directory also holds `targets.jsonl` (each target: index, waypoint, cells, centre, `placed_wall`, `reached_wall`), `positions.jsonl`, `server.jsonl`, `steps.jsonl` and the agent's own files.

| Field | Meaning |
| --- | --- |
| `label`, `mode`, `seconds`, `area`, `area_digest`, `world_seed` | Which arm ran, for how long, where. `mode` is the `--mode` of the agent flags, null if absent |
| `announce_reach` | Whether `--announce-reach` was on: an experiment, off by default, in which the server sends the player the chat line "You reached the gold block." at each reach, after recording it and before showing the next target. It reaches the mind as a chat event, so the model is told of each reach (the evaluator's reach signal); report such sessions as "with reach announcement". Off, the agent learns of a reach only by seeing the block go |
| `score_source` | `server` when the telemetry plugin's ticks scored the run, else `rcon`; `server.status` says why |
| `targets_placed`, `targets_reached`, `targets_per_10min` | Targets shown and reached, and the rate per 10 minutes |
| `time_to_target_s`, `time_to_target_median_s`, `time_to_target_max_s` | Placement to reach, from the agent's start for the first target |
| `longest_without_reach_s` | The longest wait for one target, counting the last open one up to the session's end |
| `stuck_spans`, `longest_stay_s` | Stays longer than 60 s that fit in some circle of radius 3 blocks (the smallest circle round the positions, horizontally), measured on positions thinned to one a second, and the longest stay found, so you see how close a session came |
| `deaths`, `damage_by_cause`, `lava_entries`, `fluid_s`, `falls` | Deaths (server, else the scoreboard), damage and lava from server events (null without them), seconds in water, and drops of more than 3 blocks without a landing |
| `claims` | How many claims the agent made and how many came within 2.5 and 3.5 blocks of the target then shown. Informational: a claim never counts as reaching |
| `rate_limited_calls`, `paused_s` | As in a scene result; `run_s` and the times here include the paused time |
| `status`, `failure` | `ok`, `rate-limited` as in a scene result, or `world-changed` when a surveyed block changed during the session (a sheep eating grass, say): the session stops, is scored up to then, the world is restored and `--arm`/`--repeat` go on to the next session, or `agent-failed` (no outcome line, which also raises). A world that differs at the start stops before anything is placed and raises |
| `gate` | `complete` requires the full requested duration before rounding, outcome `time`, status `ok`, and server scoring. A stopped, short, failed, world-changed or RCON-only session cannot pass. Also checks `no_stuck_span`, `no_death`, `pace_ok` (at least 3 targets per 10 minutes, so that standing still cannot pass) and `passed`. There is no pace target: sessions are run and reported, and `pace_ok` and `passed` are informational |
| `steps`, `timings`, `outcome` | The agent log's numbers as in a scene result, the timing spans (`python -m liveeval timings`) and the agent's outcome line |

The longer-play check is three 10-minute sessions and one 60-minute session per mode (careful Haiku and cruise Decider). `gate.passed` is informational; there is no pace target. Four sessions per mode take about 1.5 h; the survey and setup add about 20 minutes. Cruise with the Decider costs about $0.05 an hour in Decider calls.

## Early-game tasks

Two tasks measure a first stretch of play for the agent and for a human on the same footing: **Make a crafting table.** and **Make a stone pickaxe.** The agent sees those words as its objective and nothing else. The scene and the scoring are the evaluator's (`liveeval/early_game.py`, `liveeval/scene.py`).

```sh
python -m liveeval early_game:3 --task table                       # the default agent, 600 s
python -m liveeval early_game:3 --task pickaxe --label opus --agent-args "--mind opus"   # 1800 s
python -m liveeval early_game:3 --task pickaxe --human human_a # no agent; a person plays as human_a
python -m liveeval early_game:3 --task pickaxe --agent programming   # the programming agent, see "The programming agent" below
```

`--seconds` replaces the time cap (600 s for `table`, 1800 s for `pickaxe`). `--agent-cmd`, `--agent-args` and `--label` work as for any run; `--human` takes none of them (see "A human player" below). `--objective` does not apply. `compare` does not run these layouts: it scores a walk to a gold block, and `run_scene` refuses an `early_game` scene.

### The scene

`early_game:<seed>` is built in the arena box, like any scene. The floor is `grass_block`, not stone. The box has no row below the floor, and it is not made taller or deeper because that would change every digest of every suite. Instead an early-game run backs up and restores a larger **region**: the box, 24 blocks under its floor row, 8 over its top and 8 round it (x 872 to 928, y 52 to 92, z 82 to 148; 156,579 blocks, saved in six clones). The player can dig, build and walk in survival for up to 30 minutes, and none of that is left for the next run inside the region.

The numbers are choices, not measurements. 24 below: digging a block takes about a second and an agent turn a few seconds, so a 30-minute run should not dig 24 blocks down (a straight shaft from the floor ends at y 52); the stone pickaxe needs three cobblestone. 8 above: room for a pillar over the tallest tree. 8 round: the same 8 blocks that areas keep from the arena box, so the region's chunks are chunks no area may touch. A run that goes past any of these is not hidden: the result says whether and when the player was outside the region (`left_region`, `left_region_s`).

**What the backup protects against.** The region holds natural underground and terrain, not a made scene. Put at y 200 in open sky as it is, it would change before it was copied back: sand and gravel in its bottom layer would fall out, and water or lava at its faces would flow out for the whole run (lava can light fires, and meeting water makes cobblestone outside the box). So an early-game run first builds a one-block shell of bedrock round the backup box on its six faces (the blocks that touch it; edges and corners stay open, since nothing flows or falls through them), forceloads the shell's chunks with the box, and only then clones. A restore clones the region back first, clears the backup from its top slab down (clearing a lower slab first could let sand or water above it fall or flow), then replaces the shell with air and releases the chunks. The record has `"shell": true` while the shell stands, so a restore after a crash removes it too. Runs of any other kind have no shell and send the commands they always sent. A clone or shell fill the server refuses (for example an unloaded chunk) stops the run with an error. A save writes its record first, marked `"saving"`, so a save that fails or is interrupted after the shell is built can always be taken down: `python -m liveeval restore` (or the next save, which restores first) clears the backup, the shell and the forceloads, and copies nothing over the region, since the backup was never finished. A shell fill that finds the bedrock already there (the server says "No blocks were filled") counts as done. A failed restore keeps its record and backup for the next restore. A record with no region (from a build older than regions) is refused with an error: check the arena, then delete `logs/agent/live_world_changes.json`.

**What the backup does not protect against.** Leaves: the shell does not stop leaves decaying in the copy, and leaves cut off from their logs at the region's edge may decay and come back bare. Anything the game does inside the copy that needs no outside block, such as fluid already inside it moving about within the box or fire spread inside it, is not stopped either. Both are hypotheses from how the game works; no live run has checked them. A crash between clearing the backup and deleting the record leaves a record whose backup is air, so the next restore would clone air over the region (this was already so before the shell).

**Not restored**, whatever the player does: blocks outside the region; dropped items and experience orbs outside it, and any mob, inside or out (the restore removes only item entities inside the region); chunks that were generated because the player walked there; the advancements (they are revoked at the start, not given back); the player's position beyond the spawn it is sent to, its health, hunger and experience; and anything the server does by itself outside the region.

| Part | Rule |
| --- | --- |
| Trees | 2 or 3 oak trees. A trunk is 4 to 6 logs. The canopy is 5 by 5 without its corners on two layers, with a plus-shaped cap above the top log: the tallest tree ends at y 83, one row under the box's top (84). The lowest leaf is 2 blocks above the floor, so a player can walk under every canopy. Leaves are `persistent`, so they never decay and the scene does not change by itself. Trunks are 4 to 9.5 blocks from the start, and at least one tree is in the starting view |
| Outcrop | One block of bare stone on the grass, 2 or 3 high and 6 to 12 cells across, 8 to 15 blocks from the start, in any direction (about half of the seeds start with it out of view). Stone drops nothing without a pickaxe, so cobblestone needs a wooden pickaxe first |
| Start | A yaw of 0, 90, 180 or 270 and a cell, as in the other families |
| Rule | `problems(scene)` also requires the pieces not to overlap, and a route on foot (the block grid, trunks and the outcrop blocked) to a cell beside every trunk and beside the outcrop |

The scene has no objective of its own (it is `""`); the task gives it. `python -m liveeval sheet --suite early-game --ascii` draws it: `S` start, `T` trunk, `,` canopy, `O` outcrop. Layout 3 (the suite's) has two trees 4.5 and 6.7 blocks away in view and the outcrop 8.5 blocks away, 79 degrees off the view axis.

### Running a task

Before the contestant starts the evaluator parks the player, heals it, sets noon, clear weather and peaceful, sets survival, clears the inventory, revokes every advancement and puts the player on the start pose. It then checks that the player holds none of the six milestones below and stops with `StartNotClean` if it does (a clear that did not take would score a stale advancement as done). The spawnpoint is set to the start and put back at the end (a test name that is offline then cannot take it back: its record is dropped and it keeps the scene's spawnpoint, which is harmless for a throwaway name; the agent's player keeps its record and gets the spawnpoint at the next restore), the region is saved and restored, and dropped items inside it are removed at the restore. `immediate_respawn` is on during the run for the agent and the human alike. The inventory is cleared again when the run ends, so no later run starts with what this one made; advancements are **not** restored, and the player is left in survival at the arena spawn. When a human plays, the agent's player (`lamo`) is parked in the box corner (`PARK_POSE`, where no scene places anything, so it stays in the box but out of the way) for the run and sent to the arena spawn afterwards. That is why a human never plays as a real player (next section).

Once a second the evaluator asks the server, over RCON and never visible to the player, how many of each milestone the player carries (`clear <player> <item> 0`, which removes nothing) and whether its advancement is true (`execute if entity @a[name=<player>,advancements={...=true}]`):

| Milestone | Item | Advancement |
| --- | --- | --- |
| `log` | any log (`#minecraft:logs`) | |
| `planks` | any planks (`#minecraft:planks`) | |
| `crafting_table` | `crafting_table` | `story/root` ("Minecraft"), the `table` task's goal |
| `wooden_pickaxe` | `wooden_pickaxe` | |
| `cobblestone` | `cobblestone` | `story/mine_stone` |
| `stone_pickaxe` | `stone_pickaxe` | `story/upgrade_tools` ("Getting an Upgrade"), the `pickaxe` task's goal |

A task is done when its goal item is carried or its advancement is true. Each milestone's time is the first poll that saw it, in seconds after the contestant started, so it is late by up to a second and a little more. A milestone made and used up between two polls (a log turned into planks) is missed; the three with an advancement are not, because the advancement stays true.

The agent is stopped when the task is done (SIGTERM, then SIGKILL after 10 s if it is still running), so its counts run up to that moment, and the arena is put back even when stopping it fails. The scoring after the run, the cleanup and the whitelist removal each use a new RCON connection, so an interrupted or failed one never carries over; `bench/rcon.py` also keeps the part of a reply it has read, so Ctrl-C in the middle of one does not shift the next. The run ends at the first of: `done`, `time` (the cap), `contestant-ended` (the agent exited by itself; one last poll counts) and `stopped` (Ctrl-C; the score so far is kept).

| Field of `result.json` | Meaning |
| --- | --- |
| `task`, `objective`, `mode` (`agent` or `human`), `player`, `label` | What ran and who played. A human's label is `human`; the run id is `<time>-early_game-<seed>-<task>-<label>` |
| `done`, `time_to_done_s`, `end`, `seconds`, `run_s`, `paused_s`, `unresumed_wait` | The score and how the run ended. `seconds` is the cap; it, `run_s` and the times leave out `paused_s`, the time the game was frozen while the agent waited out a rate limit. `unresumed_wait` is true when the agent's last wait never resumed, which makes `status` `rate-limited` |
| `milestones` | Milestone name to the second it was first seen; milestones never seen are absent |
| `deaths` | From the `deathCount` scoreboard |
| `region`, `left_region`, `left_region_s` | The restored region (x0 y0 z0 x1 y1 z1), whether the player was ever outside it, and the first poll that saw it outside (seconds after the start; a step out and back within one poll is missed). A run with `left_region` true may have changed the world where nothing is put back |
| `mind_turns` | Lines of service `mind` in the run's `calls.jsonl`. `null` for an agent that writes none |
| `model_calls` | All lines of `calls.jsonl` by service |
| `cost_usd` | The sum of the cost over the calls that recorded one, else `null`: the mind's `usage.cost.total` and the controllers' `usage.costUsd` (the Decider's, for instance). |
| `inputs_applied`, `inputs_refused` | From the step log, as for `applied` and `refusals` |
| `agent_outcome`, `agent_cmd`, `agent_args`, `rate_limited_calls`, `status` | As in the other results. `agent_outcome` is `stopped` when the evaluator ended the agent at the goal; `status` is `ok` for a human |

Apart from `left_region`, positions and server telemetry are not recorded for these runs. `tools/runlog.py` indexes `run_s`, `deaths` and `agent_outcome` of the result but not yet `done` or `time_to_done_s`.

### The programming agent

`--agent programming` runs the programming agent (`liveeval/programming_agent.py`) in place of `--agent-cmd`: `bun --env-file=../.env src/cli.ts agent` from `sandbox/`, on the selected set's bridge, player and server, with the task's objective and cap. Its main loop's model is the alias `main`, `claude-opus-5-5` on `claude`, the controller agent's mind family; the table is written to `ai-config.json` in the evaluator's run directory. `--agent-args` adds flags of `agent` (`--disable-tool say`), and `--label` names it (default `programming`). The scene, the scoring, the arena lock and the restore are those above. There is no preflight. The programming agent waits out a rate limit as the controller agent does ("Rate limits" above; `sandbox/README.md`, "Rate limits"): it holds control back from its code, its time cap stands still, and it writes the `rate-limit-wait` and `rate-limit-resume` lines to its `records/rate-limits.jsonl`, which the evaluator follows to freeze the game. Paused time is left out of the cap and the scored times and reported as `paused_s`; paused for 15 minutes in all, the agent ends with outcome `rate-limited`.

The agent's run is `logs/programming-runs/<run-id>/` (`docs/LOGS.md`, "Programming agent runs") under the evaluator's run id. The evaluator's own directory, `logs/runs/<run-id>/`, is not below that root, so the launcher never mounts it. The agent process gets only `PATH`, `HOME`, `TMPDIR` and `XDG_CACHE_HOME` of the evaluator's environment, so no `LAMO_RUN_DIR`, context or model key; its routes' keys come from the repo's `.env`. When it is stopped it ends its jobs and saves its workspace within the same 10 s grace before it is killed. The result has the fields above, counted from the agent's trace and records instead of `calls.jsonl` and the step log:

| Field | From |
| --- | --- |
| `agent`, `agent_run_dir` | `programming`, and the agent's run directory |
| `mind_turns` | `turn` lines of the trace, the main loop's replies |
| `model_calls` | The turns as `mind`, and by API (`llm.generate`, `decision.query`) the model calls agent code made that reached the route |
| `cost_usd` | The cost the turns and those calls recorded |
| `inputs_applied`, `inputs_refused` | Game actions answered `Applied`, and those answered with a plumbing error or refused by the broker (no control). One whose application is unknown counts as neither |
| `rate_limited_calls` | Turns that failed with a 429, 529 or overload error, and model calls whose last answer was a 429 or 529. Refusals waited out are not counted |
| `agent_outcome` | The manifest's outcome: `time` (its own cap), `stopped` or `rate-limited`; `null` if it was killed before it wrote one. A `failed` outcome or no records fails the run |
| `jobs`, `repl_evaluations`, `papercuts` | Job records, `repl_eval` tool calls that ran, and lines of `papercut.jsonl` |

### A human player

`--human <name>` takes a test name only: `human_` and 1 to 10 lowercase letters or digits (`human_a`). Any other name is refused with the reason, because a run clears the player's inventory and advancements and does not give them back, and a real player's progress must not be lost. The server is offline-mode, so any name works once it is whitelisted.

Over RCON the run holds the arena lock, adds the name to the whitelist unless it is already there, and removes it at the end (also when the run fails) only if the run added it. The server enforces its whitelist, so the removal kicks the player. A failed removal is printed and the score is kept. If the evaluator is killed outright (SIGKILL, power loss) the name stays whitelisted: run `whitelist remove <name>` over RCON by hand. Before anything else the run prints the steps to stderr:

1. Connect to `MC_SERVER_HOST:MC_SERVER_PORT` from `run/site.env`, with the username shown (offline mode: no account, any launcher, Minecraft 1.21.11).
2. The objective, in the task's own words.
3. The run starts when the name is on the server. It waits up to 300 s for that and ends with `PlayerOffline` if nobody joins. It then clears, builds and starts as above, and ends when the task is done, the time is up, or at Ctrl-C.

### A first live check

Before the first run of a changed task, look at these, with no model call: (1) `sheet --suite early-game` for the frame (grass, oak trees, a stone block, leaves not floating); (2) a `--human human_a` run of `table`, checking that the polls see a log, planks and the table and that `story/root` flips only after the table; (3) whether the world below the grass is what a dig down should meet, and after a run that dug, that the shaft is gone (look under the floor and 24 blocks down, and at `left_region`), and that the bedrock shell at x 2871 to 2929, y 199 to 241, z 81 to 149 stands during the run (look for holes at its bottom layer and any fire, lava or cobblestone round it) and is gone after the restore; (4) in the `pickaxe` task, that the outcrop gives cobblestone only with a wooden pickaxe, and that dropped items are gone after the restore. Then run the agent.

## Results

Results are dated files in `results/`. They are frozen records and are never edited; a new test gets a new file. Results from before the mind (2026-10-09 and 2026-10-10) are in history/live-results-2026-10-09.md. The client's FOV went from 70 to 90 on 2026-10-15 (ADR-0004): do not pool runs from before that date with later ones.

| File | What it holds |
| --- | --- |
| 2026-10-09-rcon-sampler-check.md | Server events against the RCON sampler |
| 2026-10-15-modes-jump-instinct.md | Modes, jump and the instinct model |
| 2026-10-18-claims.md | Claim checks on test branches |
| 2026-10-18-height-grid-names.md | Height-grid names A/B |
| 2026-10-19-cliff-ledge.md | Cliff ledge |
| 2026-10-19-grid-ahead-cliff-ledge.md | `--grid-ahead` on the cliff ledge |
| 2026-10-19-open-session-first-trial.md | First open session |
| 2026-10-20-at-target-focused.md | At-target test, focused |
| 2026-10-20-at-target-six-arms.md | At-target test, six arms, stopped early |
| 2026-10-20-doorways.md | Doorway pilots and the partial A/B |
| 2026-10-20-inventory-crafting-check.md | Inventory and crafting check |
| 2026-10-20-longer-play.md | Eight 10-minute open sessions |
| 2026-10-23-test-switch-evidence.md | Every test switch and what live runs showed |
| 2026-10-23-early-game-pickaxe.md | Early-game stone pickaxe: the controller agent against a human |
| 2026-10-23-early-game-pickaxe-reruns.md | Early-game stone pickaxe: controller agent reruns p2 (not valid) and p3 |
| 2026-10-23-early-game-pickaxe-programming-agent.md | Early-game stone pickaxe: the programming agent's first runs |
| 2026-10-24-programming-agent-frame-size.md | The programming agent at three frame sizes (854x480, 1280x720, 1920x1080) |
| 2026-10-24-five-minute-comparison.md | Five-minute pickaxe runs: three programming-agent frame sizes on hp and within-set controller comparisons |

Plus the dated files of the sandbox, server-box and version checks (`results/2026-10-22-sandbox-probes.md`, `results/2026-10-19-hp-client-test.md`, `results/2026-10-22-version-check.md`).

Test switches are off by default. The agent's are in `agent-ts/README.md` and the `main.ts` usage text; the evaluator's `--announce-reach` is in "Open sessions in the normal world". What live runs showed for each is in `results/2026-10-23-test-switch-evidence.md`.
