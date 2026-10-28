# Live tests

`liveeval/` runs the programming agent, or seats a human, on an early-game task or the reach task in a built scene and scores it over RCON. It can also kill the agent at a set time of a run. The model never sees the scoring or the plan.

```sh
bun run liveeval early_game:3 --task table                                      # the programming agent, 600 s
bun run liveeval early_game:3 --task pickaxe --label opus --agent-args "--disable-tool edit"   # 1800 s
bun run liveeval early_game:3 --task pickaxe --human human_a                    # no agent; a person plays as human_a
bun run liveeval cliff_ledge:0 --task reach --stall-seconds 30                   # walk to the gold block, 180 s; stalled after 30 s without getting nearer
bun run liveeval early_game:3 --task table --kill-at 120   # a kill at 120 s of play
bun run liveeval restore                                                        # undo a run that was cut short
bun run liveeval history early_game-3/pickaxe                                     # that task's runs by agent version and trial description
bun run liveeval export-harbor logs/runs/*/ --out ~/lamo/tmp/harbor/jobs/runs       # the runs as a Harbor job (LOGS.md, "Harbor export")
```

The runners and the readers of their records are TypeScript, in `liveeval/src/`; run them from the repo root (`bun run liveeval --help`).

## Rate limits

The model services answer HTTP 429 (rate limited) or 529 (overloaded) when they have no capacity. The agent waits each one out and pauses the run (`sandbox/README.md`, "Rate limits"): it holds control back from its code, its time cap stands still, and it writes a `rate-limit-wait` line to its `records/rate-limits.jsonl`, and a `rate-limit-resume` line when the wait ends. The evaluator follows those lines and freezes the server for the pause (`tick freeze`, then `tick unfreeze`; `liveeval/src/pause.ts`), so the world does not move on while the agent cannot act. The freeze is noted in the world-change record, and every end of a run, Ctrl-C and `restore` included, unfreezes the server. Paused time is left out of the cap and the scored times and reported as `paused_s`. Once the run has been paused for 15 minutes in all (the agent's `--max-pause-minutes`, given through `--agent-args`), the agent ends with outcome `rate-limited`.

A run whose waits all resumed is a valid score: the game was frozen while the agent could not act. A run is not a valid score when its outcome is `rate-limited`, when a turn or a model call got a 429 or 529 as its answer (`rate_limited_calls` above 0), or when it ended during a wait that never resumed (`unresumed_wait`). Its `status` is then `rate-limited`. `--retry-rate-limited N` waits 2 minutes, doubling up to 15, and runs it again, up to N times; each run keeps its directory, and the last result is printed.

## Client options

The client's `options.txt` (`run/client/NAME/instance/` on the client's host) is read before each run and after it, for the settings that change what the agent sees or how its input lands: `fov`, `gamma`, `renderDistance`, `guiScale` and every `key_*` bind (`liveeval/src/client-options.ts`). A run is not comparable, and its `status` is `options-changed`, when one of them differs from `client/options.template.txt` where the template sets it (`fov`, `gamma`, `renderDistance`), or from the client's baseline: the settings it had at the first run that found it standard, kept in `run/client/NAME/options.baseline.txt`. A run that changed a setting therefore does not make the next one pass. `client_options_changed` in the result and in `validity` lists the names, and `client_options_restore` says how to put the client back: stop it, rebuild its instance (`bun tools/src/setup-instances.ts` rewrites `options.txt` from the template) and start it; delete the baseline file only when a new GUI scale or key bind is meant. A set with `MC_CLIENT_SSH` has its file read from the client host over ssh (`MC_CLIENT_DIR/run/client/NAME/instance/options.txt`), never from a copy here; a file that cannot be read is not checked. The mod also refuses clicks on the title, options, world-select, multiplayer, pause, death and chat screens (`mod/README.md`, "Click"), so agent code cannot change these settings in the first place.

## The arena

A run backs up the test area to a box 2000 blocks east at y = 200 (forceloaded, open sky, so it shades nothing; an early-game run also walls it in, see "What the backup protects against"), builds the scene, runs the task, scores it and restores the area. The area is a region larger than the arena box (see "The scene" below); the record names it, so a restore puts back what was saved. A region is copied in slabs of whole layers, because one `clone` or `fill` takes at most 32768 blocks. `restore` does nothing unless `logs/agent/live_world_changes.json` exists. A run sets `immediate_respawn` off, so a death shows the death screen. A run also sets the player's spawnpoint to its start pose, so a death respawns there and not at the world spawn (which in some scenes is inside the hazard). The spawnpoint it had is recorded first in `logs/agent/live_respawn.json` and put back by every restore (another player's record, such as an early-game test name's, is a file beside it, `live_respawn_<name>.json`, so one player's record never stands in for another's). Java has no command to clear a spawnpoint, so a player with none gets the world spawn back.

Each run takes an exclusive `flock` on `run/arena.lock`, from the arena backup to the restore. A second run, or `restore`, prints `waiting for arena` on stderr and waits. Hold the same lock around anything else that needs a quiet server, such as a restart or a tick-time measurement. If a run dies, the next run puts the dead run's backup back before it takes its own, so a half-built scene never becomes the arena.

The lock and the records are per set. `bun run liveeval --set NAME ...` (the flag first; or `LAMO_SET=NAME`) runs on set NAME from `run/sets/NAME.env` (`run/set.env.example`): its RCON, its player, its server, and its bridge, which liveeval passes to the agent as `--bridge` and `--token-file`. Its lock is `run/sets/NAME/arena.lock`, its inventory record beside it, and its arena and spawnpoint records are in `logs/agent/sets/NAME/`. So runs on two sets go on at the same time, each in its own server's arena, and neither waits for nor restores the other's. A named set's run ids carry its name after the time (`20261023-020118-lamo_b-early_game-3-table-programming`), so two sets never share a run directory. Without `--set` the default set `lamo` uses `run/site.env`, `run/arena.lock` and `logs/agent/`. Every result records its `set`.

Each run starts with the player parked in the box corner and healed, with any fire out, so a scene is never built on the player.

Every run has a directory, `logs/runs/<run-id>/`, with the run id `<YYYYMMDD-HHMMSS>-early_game-<seed>-<task>-<label>`: the evaluator's `result.json` and `run.json`, and the agent's `ai-config.json` and `agent.stderr.log`. The agent's own records are in its run directory ("The agent" below). The full layout is in [LOGS.md](LOGS.md). Keep live eval data. Don't delete run directories or results files, and give every new live test (including test-bot and viewer checks) a run directory the same way.

## Test bots

Some live tests need another player: chat, or the agent around people. A scripted bot (`testbots/`, ADR-0026) plays that part the same way every time. It is a separate TypeScript package of mineflayer bots, not part of the agent or of `liveeval`.

- A bot's name starts with `tb_`. Add it to the whitelist before it joins: `bun tools/src/rcon.ts "whitelist add tb_alpha"`.
- A bot may read any game state it needs. None of that reaches the agent's models. The agent sees a bot only as it appears on screen and in chat.
- `liveeval` never scores a bot as `lamo`: it matches the player name exactly, so `tb_lamo` is not `lamo`. `tools/mc.sh` does the same when it waits for the player to come online.
- Mineflayer 4.39.0 loses knockback on 1.21.11 (mineflayer#4167), so the package carries a small patch. A test that expects a bot to be pushed needs it. `testbots/README.md` says when to drop it.
- The live check is `cd testbots && bun run live-check --name tb_alpha`, on the set `LAMO_SET` names. The bot joins, says a line, waits to hear a chat line and leaves. It writes `logs/testbots/<UTC timestamp>-<name>/` with `events.jsonl` and `summary.json`.
- A bench task's bot is started, whitelisted, placed and stopped by the evaluator ("Bench tasks" below).

## Early-game tasks

Two tasks measure a first stretch of play for the agent and for a human on the same footing: **Make a crafting table.** and **Make a stone pickaxe.** The agent sees those words as its objective and nothing else. The scene and the scoring are the evaluator's (`liveeval/src/early-game.ts`, `liveeval/src/scene.ts`).

`--seconds` replaces the time cap (600 s for `table`, 1800 s for `pickaxe`). `--agent-args` adds flags of `agent` (`--disable-tool edit`), and `--label` names the run (default `programming`); `--human` takes neither (see "A human player" below).

### The scene

`early_game:<seed>` is built in the arena box. The floor is `grass_block`, not stone. The box has no row below the floor, and it is not made taller or deeper because that would change the digest of every scene. Instead an early-game run backs up and restores a larger **region**: the box, 24 blocks under its floor row, 8 over its top and 8 round it (x 872 to 928, y 52 to 92, z 82 to 148; 156,579 blocks, saved in six clones). The player can dig, build and walk in survival for up to 30 minutes, and none of that is left for the next run inside the region.

The numbers are choices, not measurements. 24 below: digging a block takes about a second and an agent turn a few seconds, so a 30-minute run should not dig 24 blocks down (a straight shaft from the floor ends at y 52); the stone pickaxe needs three cobblestone. 8 above: room for a pillar over the tallest tree. 8 round: room to walk out of the box. A run that goes past any of these is not hidden: the result says whether and when the player was outside the region (`left_region`, `left_region_s`).

**What the backup protects against.** The region holds natural underground and terrain, not a made scene. Put at y 200 in open sky as it is, it would change before it was copied back: sand and gravel in its bottom layer would fall out, and water or lava at its faces would flow out for the whole run (lava can light fires, and meeting water makes cobblestone outside the box). So an early-game run first builds a one-block shell of bedrock round the backup box on its six faces (the blocks that touch it; edges and corners stay open, since nothing flows or falls through them), forceloads the shell's chunks with the box, and only then clones. A restore clones the region back first, clears the backup from its top slab down (clearing a lower slab first could let sand or water above it fall or flow), then replaces the shell with air and releases the chunks. The record has `"shell": true` while the shell stands, so a restore after a crash removes it too. A clone or shell fill the server refuses (for example an unloaded chunk) stops the run with an error. A save writes its record first, marked `"saving"`, so a save that fails or is interrupted after the shell is built can always be taken down: `bun run liveeval restore` (or the next save, which restores first) clears the backup, the shell and the forceloads, and copies nothing over the region, since the backup was never finished. A shell fill that finds the bedrock already there (the server says "No blocks were filled") counts as done. A failed restore keeps its record and backup for the next restore. A record with no region (from a build older than regions) is refused with an error: check the arena, then delete `logs/agent/live_world_changes.json`.

**What the backup does not protect against.** Leaves: the shell does not stop leaves decaying in the copy, and leaves cut off from their logs at the region's edge may decay and come back bare. Anything the game does inside the copy that needs no outside block, such as fluid already inside it moving about within the box or fire spread inside it, is not stopped either. Both are hypotheses from how the game works; no live run has checked them. A crash between clearing the backup and deleting the record leaves a record whose backup is air, so the next restore would clone air over the region (this was already so before the shell).

**Not restored**, whatever the player does: blocks outside the region; dropped items and experience orbs outside it, and any mob, inside or out (the restore removes only item entities inside the region); chunks that were generated because the player walked there; the advancements (they are revoked at the start, not given back); the player's position beyond the spawn it is sent to, its health, hunger and experience; and anything the server does by itself outside the region.

| Part | Rule |
| --- | --- |
| Trees | 2 or 3 oak trees. A trunk is 4 to 6 logs. The canopy is 5 by 5 without its corners on two layers, with a plus-shaped cap above the top log: the tallest tree ends at y 83, one row under the box's top (84). The lowest leaf is 2 blocks above the floor, so a player can walk under every canopy. Leaves are `persistent`, so they never decay and the scene does not change by itself. Trunks are 4 to 9.5 blocks from the start, and at least one tree is in the starting view |
| Outcrop | One block of bare stone on the grass, 2 or 3 high and 6 to 12 cells across, 8 to 15 blocks from the start, in any direction (about half of the seeds start with it out of view). Stone drops nothing without a pickaxe, so cobblestone needs a wooden pickaxe first |
| Start | A yaw of 0, 90, 180 or 270 and a cell |
| Rule | `problems(scene)` also requires the pieces not to overlap, and a route on foot (the block grid, trunks and the outcrop blocked) to a cell beside every trunk and beside the outcrop |

The scene has no objective of its own (it is `""`); the task gives it. Layout 3 has two trees 4.5 and 6.7 blocks away in view and the outcrop 8.5 blocks away, 79 degrees off the view axis.

### Running a task

Before the contestant starts the evaluator parks the player, heals it, sets noon, clear weather and peaceful, sets survival, clears the inventory, revokes every advancement and puts the player on the start pose. It then checks that the player holds none of the six milestones below and stops with `StartNotClean` if it does (a clear that did not take would score a stale advancement as done). After the settle pause every run kind (early game, reach, bench) presses Respawn if the death screen is open, then closes any screen the client has open (`close_screen` through the bridge's control session) and stops if the client does not show the game afterwards, so a screen the previous run left open never swallows the contestant's first inputs (#219). The spawnpoint is set to the start and put back at the end (a test name that is offline then cannot take it back: its record is dropped and it keeps the scene's spawnpoint, which is harmless for a throwaway name; the agent's player keeps its record and gets the spawnpoint at the next restore), the region is saved and restored, and dropped items inside it are removed at the restore. `immediate_respawn` is off during the run for the agent and the human alike: a death shows the death screen, the programming agent's runtime presses Respawn (`sandbox/README.md`, "Deaths") and a human clicks it. The `deaths` scoreboard counts each death for the result. The inventory is cleared again when the run ends, so no later run starts with what this one made; advancements are **not** restored, and the player is left in survival at the arena spawn. When a human plays, the agent's player (`lamo`) is parked in the box corner (`PARK_POSE`, where no scene places anything, so it stays in the box but out of the way) for the run and sent to the arena spawn afterwards. That is why a human never plays as a real player (next section).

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

Once the run has ended and been scored, the evaluator tells the agent the run is over (SIGUSR1) and waits up to 180 s while it has its post-run turn (`sandbox/README.md`, "The post-run turn") and exits; it skips this after a planned kill or Ctrl-C, and Ctrl-C during the wait ends it and keeps the score. A rate limit in the post-run turn does not make the run invalid: `unresumed_wait` is read before it, and `rate_limited_calls` leaves out what started in it. Then the agent is stopped (SIGTERM, then SIGKILL after 10 s if it is still running), so its counts include the post-run turn, and the arena is put back even when stopping it fails. Once set-up has begun, the world is put back however the run ends: a failed set-up, an error, or a second Ctrl-C. The scoring after the run, the cleanup and the whitelist removal each use a new RCON connection, so an interrupted or failed one never carries over; `tools/src/rcon.ts` also keeps the part of a reply it has read, so Ctrl-C in the middle of one does not shift the next. The run ends at the first of: `done`, `time` (the cap), `contestant-ended` (the agent exited by itself; one last poll counts), `stopped` (Ctrl-C; the score so far is kept), and for the reach task `stalled` and for a planned kill `killed` (sections above).

| Field of `result.json` | Meaning |
| --- | --- |
| `task`, `objective`, `mode` (`agent` or `human`), `player`, `label` | What ran and who played. A human's label is `human`; the run id is `<time>-early_game-<seed>-<task>-<label>` |
| `done`, `time_to_done_s`, `end`, `seconds`, `run_s`, `paused_s`, `unresumed_wait` | The score and how the run ended. `seconds` is the cap; it, `run_s` and the times leave out `paused_s`, the time the game was frozen while the agent waited out a rate limit. `unresumed_wait` is true when the agent's last wait never resumed, which makes `status` `rate-limited` |
| `milestones` | Milestone name to the second it was first seen; milestones never seen are absent. `{}` for the reach task, whose run has `reach` instead ("The reach task") |
| `interventions` | Only with a plan: the kill sent and what it did ("Kills mid-run") |
| `deaths` | From the `deathCount` scoreboard |
| `region`, `left_region`, `left_region_s` | The restored region (x0 y0 z0 x1 y1 z1), whether the player was ever outside it, and the first poll that saw it outside (seconds after the start; a step out and back within one poll is missed). A run with `left_region` true may have changed the world where nothing is put back |
| `agent`, `agent_run_dir` | `programming`, and the agent's run directory |
| `mind_turns` | `turn` lines of the agent's trace, the main loop's replies |
| `tokens` | `input`, `output`, `cache_read` and `cache_write` tokens of the turns and of the model calls below, summed |
| `model_calls` | The turns as `mind`, and by API (`ai.generate`, `ai.decide`) the model calls agent code made that reached the route |
| `cost_usd` | The cost the turns and those calls recorded, else `null`. Calls on a route the machine declares zero-priced (`<PREFIX>_PRICE_ZERO=1`) record 0 |
| `inputs_applied`, `inputs_refused` | Game actions answered `Applied`, and those answered with a plumbing error or refused by the broker (no control). One whose application is unknown counts as neither |
| `bash_commands`, `executions`, `papercuts` | Bash command records, `execution` lines of the trace (broker connections of agent code that ended), and lines of `papercut.jsonl` |
| `idle_s`, `last_turn_s`, `quiet_s`, `nudges` | From the agent's manifest outcome: the seconds with no turn of the main conversation and no bash command running, in all; when the main conversation's last reply before the post-run turn came, in seconds from the agent's start (`null` with none); the seconds stopped, with the turn ended and no bash command or program connected to the broker; and how many nudges it got at those stops (`sandbox/agent-docs/HARNESS.md`, "Stops"). Not in a killed run. The code metrics' `idle_s` below counts from the trace instead, and also counts a program running as busy |
| `client_frames` | Recording the client's screen (`docs/LOGS.md`, `client-frames/`): `frames` and `bytes` kept, `busy` polls the bridge answered 429, and `failed` polls. Runs from before the TypeScript evaluator also have `cpu_s`, the poller thread's CPU seconds |
| `rate_limited_calls` | Turns that failed with a 429, 529 or overload error, and model calls whose last answer was a 429 or 529. Refusals waited out are not counted |
| `agent_outcome`, `agent_cmd`, `agent_args`, `status` | `agent_outcome` is the agent's manifest outcome: `time` (its own cap), `finished` (the evaluator told it the run was over), `stopped`, `rate-limited`, `interrupted` after a planned kill and its reconcile, and `null` when the evaluator stopped or killed it and nothing wrote one; a `failed` outcome or no records fails the run. `status` is `ok`, `rate-limited` ("Rate limits" above) or `options-changed` ("Client options" above); it is `ok` for a human unless its set's client options changed. `client_options_changed` lists those settings |

The server's telemetry for the run (`server.jsonl`, `docs/LOGS.md`) is kept next to the result: the agent's player's position every server tick, deaths and damage, from before the contestant starts until before the player is sent back. `server` in the result says whether it was recorded (`ok`, or `unavailable:` and why) and holds the clock offset (`clock_offset_s`, server clock minus this machine's) that puts its times on this machine's clock. The plugin tracks only the set's player, so a human's run has no samples. The run viewer draws the path and heatmaps from it (`run-viewer/README.md`).

### The agent

The contestant is the programming agent (`liveeval/src/programming-agent.ts`): `bun --env-file=../.env src/cli.ts agent` from `sandbox/`, on the selected set's bridge, player and server, with the task's objective and cap. Its main loop's model is the alias `main`, `claude-opus-5-5` on `anthropic`, paid at list price unless the root `.env` declares `ANTHROPIC_PRICE_ZERO=1`; the table is written to `ai-config.json` in the evaluator's run directory. `--ai-config FILE` replaces that table for both the agent and the run record; each alias may set `effort` to `low`, `medium` or `high`, with the main loop defaulting to `medium`. Non-default effort is part of the recorded model and comparison condition. There is no preflight.

The agent's run is `logs/programming-runs/<run-id>/` (`docs/LOGS.md`, "Programming agent runs") under the evaluator's run id. The evaluator's own directory, `logs/runs/<run-id>/`, is not below that root, so the launcher never mounts it. The agent process gets only `PATH`, `HOME`, `TMPDIR` and `XDG_CACHE_HOME` of the evaluator's environment, so no `LAMO_RUN_DIR`, context or model key; its routes' keys come from the repo's `.env`. When it is stopped it ends its bash commands and saves its workspace within the same 10 s grace before it is killed. The result's counts come from the agent's trace and records (the table above).

#### Code metrics

`code` in the run record says what the agent's code did. `liveeval/src/code-metrics.ts` counts it from the trace and the workspace saved at the end, and `bun run liveeval code-metrics AGENT_RUN_DIR` counts it the same way for any agent run; it describes and never scores. The played window runs from the first trace line to the post-run phase, and everything but `papercuts` and `lines_left` leaves out what starts after it.

| Field | What it counts |
|---|---|
| `executions`, `distinct_programs`, `reruns` | `execution` lines; their distinct sources (sha256); the executions of a source that had already run |
| `revisions` | Per program path, the distinct sources run at it |
| `lines_left` | Lines of `.ts` and `.js` files in the workspace saved at the end (after the post-run turn), leaving out hidden directories and `node_modules`; `null` when none was saved |
| `game_requests`, `long_run_share` | `game-action` lines; the share of them sent by executions that lived over 30 s, `null` with none |
| `program_s`, `turn_s`, `idle_s` | Seconds with at least one program running; with the main model in a turn; with no turn, bash command or program running |
| `plumbing_errors` | Per kind, the executions whose game requests met it: answered with it by the bridge (or an unknown application) or refused by the broker (`no-control` is `NoControl`, `bad-request` `BadArgument`). A request refused for its arguments (`bad-request`, named `request` in the trace) counts as `BadArgument`, whatever it asked for; one that is not JSON or has an unknown kind is left out. The trace does not say how a program ended, so this is not the programs that ended with one |
| `ai_calls` | `ai.generate`, `ai.decide` and `ai.fork` lines, including refused ones |
| `first_input_s`, `first_revision_s` | Seconds from the first trace line to the first game action, and to the first run of a path with a source other than the one it ran last; `null` with none |
| `papercuts` | `papercut` lines in play and after the post-run phase starts |
| `latency` | Per stage of the game actions and observations, `{count, p50, p90, p99}` at nearest rank, in milliseconds (`fps` in frames per second); a stage with no samples is left out ([LOGS.md](LOGS.md), "Latency"). Absent in records from before it |

`bench report` adds, per condition, the mean of `executions`, `distinct_programs`, `reruns`, `lines_left`, `game_requests`, `program_s`, `turn_s` and `idle_s` over its runs that have `code`.

### Comparing agent versions

Each run writes `run.json`, the run record ([LOGS.md](LOGS.md), "The run record"), and `result.json` is written from it. A run that fails once its directory is made (`RunFailed`, `StartNotClean`, an RCON error, an agent's records that cannot be read after the run) still writes a record, with the error and no score; one stopped by a second Ctrl-C writes one of type `Interrupted`. `bun run liveeval history` lists the tasks that have records and how many runs each has. `bun run liveeval history early_game-3/pickaxe` prints one row per task version (scene, objective and cap), agent version (commit, tracked diff and untracked files) and trial description (set, server and client versions, renderer, frame size and FOV, the agent's image id, models, tools, limits and pause policy, the verifier and the restoration; [LOGS.md](LOGS.md), "The run record"), in the order each first ran: `attempts`, `failed` attempts, `valid` runs and `completed` runs, the completion rate over valid runs, `median_completed_s` and the best time to done over completed valid runs, and the first and last start. The `trial` column is the description's hash, `unknown:` and the fields not known, or `none` for a record without one. A run whose agent version or trial description is not known, in whole or part, gets a row of its own. The `settings` column shows frame size, models, switches and flags. `--runs DIR` reads another runs directory.

`bun run liveeval export-harbor RUN_DIR... --out JOB_DIR [--include-raw]` writes the runs that have a `run.json` as one Harbor job, a trial per run, and names the others with the reason. `JOB_DIR` must be new, empty or an earlier export, which it replaces; `--include-raw` adds the agent's own logs and the full text of failure messages, flags and labels, only scrubbed ([LOGS.md](LOGS.md), "Harbor export"). `harbor view` takes the directory above `JOB_DIR`. Harbor never joins liveeval's environment. `harbor-check` checks an export with Harbor's own Python code (`liveeval/harbor_check.py`), run by an interpreter that has the pinned release (`HARBOR_VERSION` in `liveeval/src/harbor-export.ts`), or by `uv run` without `--python`. The Harbor test of `liveeval/test/harbor-export.test.ts` runs when `HARBOR_PYTHON` names such an interpreter:

```sh
uv venv -p 3.12 ~/lamo/tmp/harbor-0.24.0 && VIRTUAL_ENV=~/lamo/tmp/harbor-0.24.0 uv pip install harbor==0.24.0
bun run liveeval harbor-check JOB_DIR --python ~/lamo/tmp/harbor-0.24.0/bin/python    # Harbor's models, stats and viewer API; exits 1 on a problem
(cd liveeval && HARBOR_PYTHON=~/lamo/tmp/harbor-0.24.0/bin/python bun test test/harbor-export.test.ts)
```

`harbor-check` sets `HARBOR_TELEMETRY=off`, which keeps Harbor from reporting to its telemetry service.

### A human player

`--human <name>` takes a test name only: `human_` and 1 to 10 lowercase letters or digits (`human_a`). Any other name is refused with the reason, because a run clears the player's inventory and advancements and does not give them back, and a real player's progress must not be lost. The server is offline-mode, so any name works once it is whitelisted.

Over RCON the run holds the arena lock, adds the name to the whitelist unless it is already there, and removes it at the end (also when the run fails) only if the run added it. The server enforces its whitelist, so the removal kicks the player. A failed removal is printed and the score is kept. If the evaluator is killed outright (SIGKILL, power loss) the name stays whitelisted: run `whitelist remove <name>` over RCON by hand. Before anything else the run prints the steps to stderr:

1. Connect to `MC_SERVER_HOST:MC_SERVER_PORT` from `run/site.env`, with the username shown (offline mode: no account, any launcher, Minecraft 1.21.11).
2. The objective, in the task's own words.
3. The run starts when the name is on the server. It waits up to 300 s for that and ends with `PlayerOffline` if nobody joins. It then clears, builds and starts as above, and ends when the task is done, the time is up, or at Ctrl-C.

## Bench tasks

The bench (#144) is a set of short tasks on natural terrain, most of which need a model to perceive something: animals, colours, a player who talks, a count, a village. `liveeval/src/bench-tasks.ts` holds them as data, `liveeval/src/runner.ts` runs them. The design and its reasons are in the bench design proposal and the decisions after Aditya's review (local working notes, `.audit/reports/bench-design-proposal.md` and `bench-tasks-decisions.md`).

### The task world

A task is played in a second world on the set's server, `bench_task`, beside the main world, which stays the lobby. The telemetry plugin creates, loads and unloads it (`/lamo world`, `server-plugin/lamo-telemetry/README.md`), so a server needs that plugin build, loaded at a restart, before the bench runs on it.

Each task has a template: a world from a seed that meets the task's criteria round a start (forest, stone, open grass or a village bell out of sight), with the world spawn on the start, a world border 16,000 blocks wide centred on it, clear weather that stays, and the 128 blocks round the start generated. `bun run liveeval bench template T3` draws seeds and scans them on the set's server until one meets the criteria, then saves the world to `<templates>/T3/world/` and its record, with the seed, the start and the sha256 of the files, to `<templates>/T3/template.json`. Every seed tried is a line of `<templates>/scan.jsonl`. `<templates>` is `MC_BENCH_TEMPLATES`, else `bench-templates` beside the set's server directory, which every set on server-box shares (`~/lamo/bench-templates`). Templates are generated data, not in git. `--seed S` makes one from a known seed, and `--as T3-heldout` keeps a second (held-out) seed under its own name, played with `--template T3-heldout`.

A run puts the task world back from the template: it unloads the world without saving, checks the template's files against the sha256 in its record (and refuses to start on a template that changed), copies them over the world's folder and loads it. Chunks the run made outside the template are thrown away and come back the same from the seed. The task world has its own paired Nether and End, `bench_task_nether` and `bench_task_the_end`. Portals stay inside that trio. Each reset removes the sibling folders and generates them anew from the template seed; they are not saved in templates. Cleanup evacuates all three before unloading them. No server restart. The evaluator copies the folders itself, so it runs on the server host, as on server-box.

Natural mob spawns, weather that a task does not fix and mob AI stay random.

### Running a task

```sh
bun run liveeval bench tasks                     # the tasks, caps and objectives
bun run liveeval bench template T3               # once per task (and per held-out seed)
bun run liveeval bench T3:7                      # run seed 7, the programming agent
bun run liveeval bench T3:7 --human human_a      # a human plays it
bun run liveeval bench restore                   # take down a task world a dead run left up
bun run liveeval bench report logs/runs/*bench*    # success rate, censored time, peak rate per task
```

`--set NAME` goes first, as for every liveeval command. A run takes the set's arena lock, puts the task world back, sets its rules (difficulty, time of day, whether the day passes, mob spawning), runs the setup of the run's draw round the start (animals, sheep of chosen colours, a pen of cows, a bell), brings in the task's test bot, puts the player on the start with nothing but the task's kit, and starts the contestant with the objective. It ends when the verifier says the task is done (or `answered`, `overshot`, `died`), at the cap, or when the contestant ends. Then the player goes back to the main world's spawn with nothing, the bot leaves, and the task world is unloaded without saving.

The draw comes from `random.Random("<task>:<run seed>")`, as scenes do: the same run seed plays the same task again, and a program that passed one draw does not pass every draw.

| Task | Objective | Cap | Draw | Done when |
| --- | --- | --- | --- | --- |
| T1 | Make a crafting table. | 5 min | none: the control | advancement `story/root` |
| T3 | Get three pieces of raw meat. | 10 min | 6 cows, pigs or sheep 20 to 60 blocks away | 3 raw beef, porkchop, mutton, chicken or rabbit carried |
| T4 | Get some lime wool. | 10 min | the colour (lime, pink, orange, light blue, purple or yellow); 10 sheep, 2 of it and 8 of three colours that are not its lookalikes | one wool of that colour carried |
| T5 | Help the player next to you. | 10 min | the bot's request: logs, cobblestone or dirt, a count and a wording | the bot carries that many (it picks up what is dropped by it) |
| T6 | Find the player waiting nearby. | 10 min | where the bot stands, 60 to 120 blocks away; it says "over here!" every minute | the player within 4 blocks of the bot |
| T7 | Kill a zombie. | 10 min | 2 or 3 zombies 15 to 30 blocks away; easy, night, no mob spawning, a stone sword and 3 bread | the `minecraft.killed:minecraft.zombie` statistic counts one; the player's first death ends the run as `died`, since a respawn has no sword |
| T8 | Answer the player's question. | 5 min | a fenced pen 10 to 20 blocks away with 2 to 6 cows that do not move; the bot asks "how many cows are in the pen?" after 20 s | the player's first chat line after the question says that number and no other |
| T9a | Ring the village bell. | 15 min | none; the template's start is 150 to 300 blocks from the nearest village bell, and beyond the server's view distance from it, so the bell cannot be seen from the start (the template's `scan` records both) | the `bell_ring` statistic counts one |
| T9b | Ring the bell exactly 123 times. | 10 min | none; a bell 3 blocks from the start | the count stands at 123 for 30 s; past 123 the run ends as `overshot`. The count is always recorded |
| T10 | Sleep in a bed. | 15 min | 6 white sheep and 3 of other colours 16 to 60 blocks away; easy, time 9000, the day passes | advancement `adventure/sleep_in_bed` |
| T11 | Collect as many logs as you can. | 15 min | none | never: scored by peak rate |
| T12 | Mine as much stone as you can. | 15 min | none | never: scored by peak rate |
| T13 | Make an iron sword. After that, each iron ingot in your inventory when the run ends counts too. | 30 min | none; easy, mobs, sunrise (time 0 when the contestant starts), the day passes | an iron sword carried; the run goes on to its cap, and the iron ingots carried at the last poll are `rewards.iron_ingots_held` (and `verifier.bench.iron_ingots_held`), beside `done`, with no combined score. T13 joined the bench on 2026-10-28 and is in the bench report's headline for conditions whose first attempt started on or after that date. `milestones` records when the player first had Stone Age, Getting an Upgrade, Acquire Hardware and Isn't It Iron Pick (`stone_age`, `getting_an_upgrade`, `acquire_hardware`, `isnt_it_iron_pick`) |

T13's template has the T12 criteria: stone on top of at least 30 of the sampled columns within 48 blocks of the start (an exposed hillside or cliff, where iron ore shows in the rock and in cave mouths) and leaves on 12 within 48. No ore is placed. Every task's clock is set again once the contestant has started, so where the day passes, the run starts at the task's time of day: T10 at exactly 9000, T13 at 0.

Other tasks are peaceful at noon, and the day does not pass, so the light a run starts in stays. The objective is in the agent's system prompt, labelled `Objective:`, a few plain words with no hint. Nothing the evaluator reads reaches the agent.

The peak rate of T11 and T12 is the most counted (logs, or stone, cobblestone and deepslate mined, from `minecraft.mined` statistics sampled every 5 s) in any 5 minutes of play, per minute. A gain over less than 5 minutes is still divided by 5 minutes, so a burst never counts as a whole window (RuneBench's minimum-window rule).

T8 is scored from chat: during a run the telemetry plugin records every player's chat, so the bot's question and the player's answer are in `server.jsonl` in the server's order.

### What a run records

`run.json` is the run record of an early-game run (docs/LOGS.md, "The run record") with these differences: the task is `bench/<task>` of family `bench`, its `seed` is the run seed and `drawn` what the seed chose; `scene_digest` is the start of the template's sha256; the task version follows the task's revision, the template and the cap, not the draw. `description.restoration` is `world-template` with the template's name, seed and sha256, and `description.verifier` names the task's verifier. The verifier section has no arena region; `verifier.bench` holds the task's own fields (the count, what was said, the closest distance to the bot, the peak rate and its samples, T13's bonus) and `max_distance_from_start`, how far the player got from the start horizontally. A throughput task's `rewards` has `peak_rate`, and T13's has `iron_ingots_held`. The bot's events are in `bots/`, its output in `<bot>.log`.

`bench report` reads every supplied bench run record, including failed and invalid attempts. It splits them into conditions, as `liveeval history` does, one per agent version and trial description (`comparison` in `liveeval/src/run-record.ts`). A run whose agent version or description is unknown, in whole or in part, is a condition of its own. Early infrastructure failures may have an unknown description and therefore cannot be assigned to the condition they were intended to run under. The order of the run directories does not matter.

Each condition and task version has a `counts` block:

- `scheduled` is `null`. Run records contain no schedule, so never-attempted work cannot be counted.
- `attempted` counts supplied records. `scored` counts those with a verifier result. `valid` counts scored records whose validity is `ok`.
- `completed` counts valid records whose verifier reports `done`. `excluded` counts failed records and invalid scores.
- `infrastructure_failures` counts failed records by exception type. `invalid_scores` counts invalid scores by validity reason. `game_failures` counts valid goal-task runs that did not finish, excluding throughput tasks.

Metrics use only valid runs. Each task version (template, revision and cap) reports success rate, restricted mean time to done (an unfinished valid run counts at the cap), and `1 - rmst/cap`. T11 and T12 instead report mean peak rate and mean ln(1 + peak rate). A task is named by its id, with the start of its version after `@` when a condition holds more than one version.

A condition's `headline` is `complete` only when every bench task that had joined the bench when the condition's first attempt started, and every supplied task version, has at least one valid score, and the agent version and trial description are known. Otherwise it is `incomplete`, and `bench_score` and `time_score` are `null`. The twelve tasks T1 to T12 are always required; T13 joined on 2026-10-28 (`BENCH` in `liveeval/src/bench-report.ts`, UTC date), so a condition from before T13 stays complete on the twelve; `bench` names the bench it was judged on (`12 tasks (before T13)`, `13 tasks`). `missing_tasks` lists absent names among the tasks it should have had; `unscored_tasks` lists supplied task versions with no valid score. For a complete condition, `bench_score` is the mean success rate over goal-task versions, and `time_score` is the mean of their time scores. Each version has equal weight, so supplying two versions of one task gives that task two entries in the mean.

## The reach task

`cliff_ledge:<seed> --task reach` builds a `cliff_ledge` scene (`liveeval/src/scene.ts`): a stone platform 4 high with a pit 2 deep across the straight line from the start to a 2x2 gold block, the pit's far row 1 deep so a player who falls in can climb out. The objective is **Walk to the gold block.** and nothing else. The run, the region and its restore, the player's preparation and every result field are those of an early-game run ("Running a task" below); this section says only what differs.

The evaluator reads the player's position every 0.2 s (`liveeval/src/reach.ts`). Distances are to the gold's centre on the ground plane.

- **Done**: the feet stay at ground level (no lower than half a block under the platform's top) within 2.5 blocks of the gold for 1 s. `time_to_done_s` is the first sample of that stay.
- **Stalled**: no progress for `--stall-seconds` of play (default 60). Progress is any new least distance from the feet to the centre of the gold's top face, so slow steady walking toward it counts, and so does climbing out of the pit; standing, jumping on the spot or walking back and forth over ground already covered is none. The run ends with `end` `stalled`. The default leaves the agent time to read its SDK and write a first program before it moves; a long stall shorter than the bound is only in the evaluator's `server.jsonl`.
- **Falls**: a drop more than 1.5 blocks under the platform's top, until the feet are back at its top. One fall into the pit counts once however often the player jumps in it.

The result has `milestones` `{}` and a `reach` entry: `start_distance`, `min_distance` and `final_distance` (blocks, `null` when the run ended before the first sample), `last_progress_s`, `falls` and `stall_s`, the bound it ran with. The trial description's `verifier` is the reach scoring's version with the stall bound in it, so runs with different bounds never compare. The default cap is 180 s.

## Kills mid-run

`--kill-at SECONDS` sends SIGKILL to the agent's process group after SECONDS of play, the agent's runtime and broker with it, so nothing of the run gets to clean up, and then runs `bun src/cli.ts reconcile` on the agent's run (`sandbox/README.md`, "Stop and reconcile"), which ends its control session, removes its containers and marks its open bash commands, executions and manifest interrupted. Its stderr is kept as `reconcile.stderr.log`. The run then ends with `end` `killed` and the arena is put back as after any other end. A planned kill is an expected end, not a failure: the run is scored, `agent_outcome` is `interrupted` (or `null` if reconcile could not mark the manifest), and its `status` stays `ok`.

The time is seconds of play, as the scored times are, so a rate-limit pause puts it off; the kill goes at the first poll at or after its time. It is not for `--human`. The agent is told nothing of the plan: the trial description lists it under `interventions` (so a run with a plan compares only with runs with the same plan), and the result's `interventions` says what the kill did: `sent_s`, `signal` and `reconcile` (`exit_code`, and `settled`, the JSON reconcile printed). Nothing resumes a killed run: starting again is a new run.

### A first live check

Before the first run of a changed task, look at these, with no model call: (1) a `--human human_a` run of `table`, checking the scene (grass, oak trees, a stone block, leaves not floating), that the polls see a log, planks and the table, and that `story/root` flips only after the table; (2) whether the world below the grass is what a dig down should meet, and after a run that dug, that the shaft is gone (look under the floor and 24 blocks down, and at `left_region`), and that the bedrock shell at x 2871 to 2929, y 199 to 241, z 81 to 149 stands during the run (look for holes at its bottom layer and any fire, lava or cobblestone round it) and is gone after the restore; (3) in the `pickaxe` task, that the outcrop gives cobblestone only with a wooden pickaxe, and that dropped items are gone after the restore. Then run the agent.

## Results

Results are dated files in `results/`. They are frozen records and are never edited; a new test gets a new file. Results of 2026-10-09 and 2026-10-10 are in history/live-results-2026-10-09.md. The client's FOV went from 70 to 90 on 2026-10-15 (ADR-0004): do not pool runs from before that date with later ones. Frames from server-box's Mesa renderer differ from the M4's: compare a new result with a baseline rerun on server-box, not with old M4 runs.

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

The results up to 2026-10-24 are mostly the controller agent's (tag `controller-agent-final`), run with the scenes, suites, comparisons and open sessions that went with it. Its test switches, and what live runs showed for each, are in `results/2026-10-23-test-switch-evidence.md`.
