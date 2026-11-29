# Live tests

`liveeval/` runs the programming agent, or seats a human, on an early-game, reach or bench task, or in free play, and scores it over RCON. It can also kill the agent at a set time of a run. The model never sees the scoring or the plan.

A run is a spec file, and its arguments are config files only:

```sh
bun run liveeval run liveeval/specs/smoke.json                     # a 2-minute early-game run on lamo_b
bun run liveeval run liveeval/specs/t13-terra-medium.json          # bench task T13, GPT-6.1 Terra at medium effort
bun run liveeval run my-run.json --ai-config ~/ai.json             # a spec that names no AI config, with this one
bun run liveeval restore                                           # undo a run that was cut short
bun run liveeval history early_game-3/pickaxe                      # that task's runs by agent version and trial description
bun run liveeval export-harbor logs/runs/*/ --out ~/lamo/tmp/harbor/jobs/runs   # the runs as a Harbor job (LOGS.md, "Harbor export")
```

Run from the repo root inside `nix develop`; `bun run liveeval --help` lists the commands. The bench has its own section below.

## The run spec

A run spec is a JSON file: `RunSpec` in `liveeval/src/run-spec.ts`, the one schema both `liveeval run` and the sandbox's `agent --config` read. JSON, not TOML, because the spec a run played is written back into its records and that copy is itself a spec `liveeval run` takes again. A one-off check is a small spec of its own; there are no per-setting flags. `liveeval/specs/` has examples: `smoke.json` (2 minutes of `table` on `lamo_b`), `t13-terra-medium.json` (bench task T13 on the paid `openai` route), `dragon.json` (free play: kill the ender dragon in 3 hours, with a reminder of the time left every 10 minutes) and `swarm-t13.json` (a team run, "Team runs").

```json
{
  "label": "smoke",
  "set": "lamo_b",
  "play": { "kind": "early_game", "task": "table", "seed": 3 },
  "seconds": 120,
  "agent": { "ai_config": { "aliases": { "main": { "route": "anthropic", "model": "claude-haiku-5-5" } }, "spendUsd": 1 } }
}
```

- `play` is what the run plays: `{ "kind": "early_game", "task": "table" | "pickaxe", "seed" }`, `{ "kind": "reach", "seed", "stall_s"? }`, `{ "kind": "bench", "task": "T3", "seed", "template"? }` (the task's own template unless named) or `{ "kind": "free", "objective", "template", "advancement"?, "milestones"? }` (done once the player has the advancement, else played to the cap). `milestones` is a list of `{ "title", "needs", "item"? }` that the agent's nudges report on (`sandbox/src/run-facts.ts`); a bench task that has them (T13) gives them to its agent in the free play spec the harness writes for it.
- `set` (default `lamo`), `seconds` (the time cap in seconds of play; the task's own when left out, 600 for free play), `label` (names the run; default `programming`), `human` (a test name: a person plays, no agent), `kill_at_s` ("Kills mid-run"), `reminder_every_s` (a server message to the player of the time left, `1 h 20 min left`, every so many seconds of play) and `retry_rate_limited` ("Rate limits").
- `agent`: `ai_config` (the AI config inline) or `ai_config_file` (a path relative to the spec), else `--ai-config FILE`, else `sandbox/ai-defaults.json`; at most one of the three. Each is decoded with the sandbox's own `AiConfig` (`sandbox/src/ai-config.ts`) when the spec is read, before any world is built. `model` (the main loop's alias, default `main`), `reads` (helper reads, default `entities`, `crosshair`, `heightGrid` and `visibleSurfaces` (on by default since 2026-11-22, #240), plus `around` with the default sight; `itemNames`, `screenCues` and `subtitles` only when named; `[]` for none; a run record's trial description and the conditions digest cover it, so runs with and without reads are different conditions), `height_grid` (`ahead`, 5 to 10 cells, and `own_column`; `sandbox/README.md`, "Helper reads"), `disabled_tools`, `porcelain` (default `true`; `false` leaves `mcsdk.bot` out of the run's SDK, `sandbox/README.md`, "Porcelain"), `frames` (default `true`; `false` gives agent code and the run's models no image, the game's frames included, `sandbox/README.md`, "Frames"), `frame_format` (`png` or `jpeg`, the format of the images the run's models get; left out, each model's route decides: JPEG on `cerebras`, PNG elsewhere) and `frame_quality` (the JPEG quality, 1 to 100, default 80; refused with `frame_format: "png"`; `sandbox/README.md`, "The format of model images"; each is a different condition), `coordinates` (default `false`; `true` gives the agent the player's feet from the world spawn the run starts at, so the start reads about 0, y, 0: the `coordinates` read, `Observation.coordinates`, `bot` results' `state` and the `State:` lines; `x` and `z` count from the spawn that bench and free play worlds set at the start, `y` is the world's; ADR-0030 otherwise keeps the position out; a different condition), `sight` (`around` by default since 2026-11-22, or `screen`; `around` adds the `around` read, what is in sight in every direction within 48 blocks with distance and heading, and with it the `around:` line of the `State:` text and `gather`'s search in any direction; the agent still breaks, uses and attacks only what the crosshair meets; ADR-0052; a different condition: the spec's digest and the manifest's `switches.around` tell the runs apart), `act` (default `false`; `true` gives the main loop the `act` tool, snippets run in a warm runtime in the sandbox, `sandbox/README.md`), `max_pause_minutes` (default 15), `bash_wait_ms` (how long a `bash` call waits before it answers `running`, default 15,000; the run's `/work/docs/HARNESS.md` states it; a fast model's spec sets it lower), `spend_cap_usd` (the most all the run's model calls may cost, in US dollars at list prices: main turns, compaction summaries, forks and the SDK's `ai.*` calls; default $5 for `early_game` and `reach`, $20 for `bench`; a `free` spec must name it, so a long run states what it may spend; the AI config's `spendUsd` caps the SDK's calls alone; the manifest's `limits.spendCapUsd` carries it into the trial description; at the cap the run ends with outcome `spend-capped`, `sandbox/README.md` "Spend cap"), `seed_knowledge` (a directory, relative to the spec), `wiki` (default `false`; `true` copies the generated game wiki of `~/lamo/wiki/1.21.11` into `/work/wiki`, a string names another wiki directory relative to the spec; ADR-0051, `sandbox/README.md`; a different condition), `library` (ADR-0050; `repo`, the library's git repository, relative to the spec; `ref`, the branch, tag or commit, default `HEAD`, which the run pins to its commit before it starts, so every player and retry gets the same snapshot; `refine`, default `false`, which refines the library from the run after it is scored (every scored run's `/work/skills` and `/work/notes` are kept in it as candidates either way); the commit is mounted read-only at `/library` and recorded as the manifest's `knowledge.libraryCommit`, so runs of different libraries do not compare; RUNBOOK.md, "Library") and `compaction` (`background_start_tokens`, `keep_recent_tokens`, `reserve_tokens`; each left out is what `compactionFor` gives the model; and `prompt`, the summary prompt: `game`, the default, which is given the objective and the time left, `stock`, pi-durable's own, or `shelley`, where the model compacts its own context with the `compact` tool when asked and the game summary runs only at the blocking threshold; and `summary_alias`, an `llm` alias of the AI config whose model writes the game summaries in place of the main loop's, which the `stock` prompt refuses; `sandbox/README.md`).

The run directory gets `spec.json`, the spec as the run played it: the AI config inline, paths absolute, defaults and the time cap written out. `run.json` holds the same as `spec`, and the trial description holds `spec_digest`, the digest of all of the spec but `label`, `play`, `seconds` and `retry_rate_limited` (what the run plays and its time cap are in the record's `task`, the cap in its `version`, so one spec played on bench tasks of different caps is one condition), so runs of one spec compare and a run is reproducible from its record. Records from before run specs have neither field; their descriptions compare as they did.

## Rate limits

The model services answer HTTP 429 (rate limited) or 529 (overloaded) when they have no capacity. The agent waits them out and pauses the run (`sandbox/README.md`, "Rate limits"). The evaluator follows the `rate-limit-wait` and `rate-limit-resume` lines of `records/rate-limits.jsonl` and freezes the server for the pause (`tick freeze`, then `tick unfreeze`; `liveeval/src/pause.ts`), so the world does not move on while the agent cannot act. Every end of a run, Ctrl-C and `restore` included, unfreezes it. Paused time is left out of the cap and the scored times and reported as `paused_s`. After 15 minutes of pause in all (the spec's `agent.max_pause_minutes`) the agent ends with outcome `rate-limited`.

A run that ends `spend-capped` is a valid record of a capped run, with status `ok`: its score is what it reached before the cap. A run whose waits all resumed is a valid score. A run is not when its outcome is `rate-limited`, when a turn or a model call got a 429 or 529 as its answer (`rate_limited_calls` above 0), or when it ended during a wait that never resumed (`unresumed_wait`). Its `status` is then `rate-limited`. A spec's `retry_rate_limited: N` waits 2 minutes, doubling up to 15, and runs it again, up to N times; each run keeps its directory, and the last result is printed.

## Validity

One rule judges every scored run, alone or in a team (`statusOf` in `liveeval/src/availability.ts`), in this order: `options-changed` (a guarded client setting changed, "Client options" below), `off-world` (the server's telemetry first saw the player outside a bench or free play run's task world), `rate-limited` ("Rate limits" above), `unavailable` and `no-play`, else `ok`. Only `ok` is a valid score.

`unavailable` reads the agent's records for the time it could not act: the rate-limit pauses of `records/rate-limits.jsonl`, the control outages (a `control-lost` line to its `control-regained`) and the client outages of the trace (a run of `ClientGone` failures with no answered request between them). A run alone has the game frozen during its pauses and control outages, so their time is paused, not lost; a team's game plays on, so each counts against its player. A run is `unavailable` when less than 80% of the window of play outside the frozen time was free of outages. `no-play` is an agent's run that applied no input. The record keeps the numbers as `validity.availability` (`LOGS.md`, "The run record").

`liveeval rescore RUN_DIR...` judges recorded runs again with the current code (`liveeval/src/rescore.ts`). It reads each run's record and the agent's records and prints one JSON line per run: its outcome, status and score before and after, and what changed. It never edits a run's files; with `--write` it adds `rescored.json`, the record as the current code would write it, beside `run.json`. The score itself comes from the run: the verifier polled the game while it ran, and the server's telemetry does not hold the inventory or advancements to score it again. A run that failed after play ended, as #258's did, keeps its score in `verifier.json` from when that file was added; one from before has none to recover.

## Continuing a stopped run

A free play run that stopped before it was done or out of time (it was rate-limited past its pause allowance, lost its bridge control session, crashed or was killed) can go on as a new segment. On such a stop the evaluator reads the player's position, dimension, inventory, equipment and experience while they are still in the world, saves the world and copies its task dimensions to the run directory's `checkpoint/world/`, and writes `checkpoint/checkpoint.json` with why it stopped, the play time and the spend so far (`liveeval/src/continuation.ts`). The sandbox keeps `records/carry.txt`, the conversation as text: the last compaction summary whole, then the newest messages that fit.

A continuation spec names the stopped segment's run directory, relative to the spec:

```json
{ "continue": "../../logs/runs/20261106-120000-lamo_c" }
```

Everything else comes from that segment's `spec.json`, so `--ai-config` is refused. The new segment loads the checkpoint world instead of the template, puts the player back with what they carried, and starts the agent with the earlier workspace and the carried conversation, its first event saying the run was continued. Its time cap and spend cap are what the earlier segments left. Health, food, advancements and a bed spawn are not carried. Its run id is the first segment's with `-cN`, and its record's `segment` (`index`, `first`, `previous`) links the segments; the run viewer shows them as one run. Continuing a segment that was itself continued gives the next index.

## Team runs

A spec with `team` is a team run (ADR-0048, `liveeval/src/team.ts`): several programming agents, one per player, play its task together on the spec's set's server, on one world, for one score. `liveeval/specs/swarm-t13.json` plays bench task T13 with three players, with the coordinates read on and 60 s of protection after each respawn, so players can meet and a fresh start is not a death loop.

```json
"team": {
  "stagger_s": 5,
  "players": [
    { "set": "lamo_e", "personality": "decisive, short messages" },
    { "set": "lamo_e2", "agent": { "ai_config_file": "haiku.json" } }
  ]
}
```

- `play` is a bench task or free play on a template: one world for all. A team run has no `human` and no `kill_at_s`.
- Each player's `set` is the spec's set or a player of its server (`tools/clients.sh add`, RUNBOOK.md, "Many clients on one server"); each plays through its own set's client and bridge. A player's `name`, if the spec gives one, must be the name its set's client plays as (`tools/clients.sh rename SET NAME` changes it; the run refuses a mismatch). No player gets a role: its first message has the team objective, the other players' names, its `personality`, if the spec gives one, which no other player sees, and to talk in the game's chat and keep plans, notes and programs in `/team` (`playerObjective`); the agent's docs say how chat and `/team` work. `agent` is the player's agent settings over the spec's, key by key; an `ai_config` or `ai_config_file` there replaces the spec's AI config. `spend_cap_usd` is each player's own.
- The world is set up once and every player is put on the start with nothing, then all but the first are spread 2 to 5 blocks round it (`spreadplayers`), so they do not stand in each other's way; each respawns at the start; the agents start `stagger_s` seconds apart (default 5). `seconds` is the team's time limit in wall-clock seconds: the game is not frozen while one agent waits out a rate limit.
- Every sandbox of the run gets `--team-dir`, the team's run directory: `roster.json` and `shared/`, mounted at `/team`. The players talk in the game's chat; there is no other channel between them.
- The team's chat is kept in `logs/runs/RUN_ID/chat.jsonl`, one line `{ time, from, text }` per chat message a player sent, appended at each poll from the server's telemetry (a line starting with `/` is a command and is left out).
- The team's score: done when any player meets the objective, at the earliest; each milestone at the first player who reached it; the rewards summed over the players (for T13, `iron_ingots_held` is the team's ingots). The run ends at the time limit, when a player meets an objective that ends a run, when every agent stopped, or at Ctrl-C.
- The server's telemetry tracks every player of the team while the run is open (`/lamo run start ID PLAYER...`), so `server.jsonl` has each one's samples and `respawn_protection_s` guards each one.
- While the run plays, `logs/runs/RUN_ID/live.json` is rewritten after each poll: `elapsed_s`, `seconds`, the team's `score` so far, `by_player`, each player's `deaths`, the number of lines in the chat log (`chat_lines`), and `ended`, false until the poll that ends the run, then its end (`done`, `time`, `contestant-ended`).
- `liveeval/specs/director-lamo_e.json` is the base spec of the OpenClaw director's runs (ADR-0049, RUNBOOK.md, "OpenClaw director"): free play on `t13-w1` from sunrise (about ten minutes of daylight) with three players, the director on the roster and the team home `swarm`, so each player's `/team/home` lasts across the director's runs as the world does; the director puts its own objective and length in.
- `team.director: true` adds `{ "name": "director", "outside": true }` to the roster: someone outside the game (a person, or a program such as an OpenClaw director) who speaks in the game's chat as `<director>` (RCON `tellraw`, a server message to the players), appends its own lines `from: "director"` to `chat.jsonl` and reads the players' there.
- Each player has its own folder, `/team/home/PLAYER`. With `team.home: NAME` it starts as team home `NAME` left it (`logs/team-homes/NAME/PLAYER`) and is kept there when the run ends, however it ends, so a player's notes last from run to run under its name. With `save_world_as`, a lasting team keeps both its world and its notes.
- `team.save_world_as: NAME` saves the world as the run leaves it as template `NAME` (in `MC_BENCH_TEMPLATES`, `bench-templates/`) when the run ends, however it ends once the world was set up, with the played template's task, seed and start. A later spec with `play.template: NAME` plays on what this run built; the players' inventories are not kept.
- Records: `logs/runs/RUN_ID/team.json` (the team score, each player's own, `chat_lines`, each player's run id, outcome and cost) beside the roster, chat log, shared folder and `server.jsonl`; each player's run is an ordinary run directory, `logs/runs/RUN_ID-PLAYER/`, whose record's verifier is the team's score with the player's own under `bench.player`, and whose agent run is `logs/programming-runs/RUN_ID-PLAYER/`.

## Client options

The client's `options.txt` (`run/client/NAME/instance/` on the client's host) is read before each run and after it, for the settings that change what the agent sees or how its input lands: `fov`, `gamma`, `renderDistance`, `guiScale` and every `key_*` bind (`liveeval/src/client-options.ts`). A run is not comparable, and its `status` is `options-changed`, when one of them differs from `client/options.template.txt` where the template sets it (`fov`, `gamma`, `renderDistance`), or from the client's baseline: the settings it had at the first run that found it standard, kept in `run/client/NAME/options.baseline.txt`. A run that changed a setting therefore does not make the next one pass. `client_options_changed` in the result and in `validity` lists the names, and `client_options_restore` says how to put the client back: stop it, rebuild its instance (`bun tools/src/setup-instances.ts` rewrites `options.txt` from the template) and start it; delete the baseline file only when a new GUI scale or key bind is meant. A set with `MC_CLIENT_SSH` has its file read from the client host over ssh (`MC_CLIENT_DIR/run/client/NAME/instance/options.txt`), never from a copy here; a file that cannot be read is not checked. The mod also refuses clicks on the title, options, world-select, multiplayer, pause, death and chat screens (`mod/README.md`, "Click"), so agent code cannot change these settings in the first place.

## The arena

A run backs up the test area to a box 2000 blocks east at y = 200 (forceloaded, open sky, so it shades nothing; an early-game run also walls it in, see "What the backup protects against"), builds the scene, runs the task, scores it and restores the area. The area is a region larger than the arena box (see "The scene" below); the record names it, so a restore puts back what was saved. A region is copied in slabs of whole layers, because one `clone` or `fill` takes at most 32768 blocks. `restore` does nothing unless `logs/agent/live_world_changes.json` exists. A run sets `immediate_respawn` off, so a death shows the death screen. A run also sets the player's spawnpoint to its start pose, so a death respawns there and not at the world spawn (which in some scenes is inside the hazard). The spawnpoint it had is recorded first in `logs/agent/live_respawn.json` and put back by every restore (another player's record, such as an early-game test name's, is a file beside it, `live_respawn_<name>.json`, so one player's record never stands in for another's). Java has no command to clear a spawnpoint, so a player with none gets the world spawn back.

Each run takes an exclusive `flock` on `run/arena.lock`, from the arena backup to the restore. A second run, or `restore`, prints `waiting for arena` on stderr and waits. Hold the same lock around anything else that needs a quiet server, such as a restart or a tick-time measurement. If a run dies, the next run puts the dead run's backup back before it takes its own, so a half-built scene never becomes the arena.

The lock and the records are per set. A spec's `set` (and, for the other commands, `bun run liveeval --set NAME ...`, the flag first, or `LAMO_SET=NAME`) runs on set NAME from `run/sets/NAME.env` (`run/set.env.example`): its RCON, its player, its server, and its bridge, which liveeval passes to the agent as `--bridge` and `--token-file`. Its lock is `run/sets/NAME/arena.lock`, its inventory record beside it, and its arena and spawnpoint records are in `logs/agent/sets/NAME/`. So runs on two sets go on at the same time, each in its own server's arena, and neither waits for nor restores the other's. A named set's run ids carry its name after the time (`20261023-020118-lamo_b-early_game-3-table-programming`), so two sets never share a run directory. The default set `lamo` uses `run/site.env`, `run/arena.lock` and `logs/agent/`. Every result records its `set`.

Each run starts with the player parked in the box corner and healed, with any fire out, so a scene is never built on the player.

Every run has a directory, `logs/runs/<run-id>/`, with the run id `<YYYYMMDD-HHMMSS>-early_game-<seed>-<task>-<label>`: the evaluator's `result.json`, `run.json` and `spec.json`, and the agent's `agent-spec.json` (the spec it was given, playing the drawn objective for the run's cap) and `agent.stderr.log`. The agent's own records are in its run directory ("The agent" below). The full layout is in [LOGS.md](LOGS.md). Keep live eval data. Don't delete run directories or results files, and give every new live test (including test-bot and viewer checks) a run directory the same way.

## Test bots

Some live tests need another player: chat, or the agent around people. A scripted bot (`testbots/`, ADR-0026) plays that part the same way every time; `testbots/README.md` has the script API and the live check.

- A bot's name starts with `tb_` and is whitelisted before it joins: `bun tools/src/rcon.ts "whitelist add tb_alpha"`.
- A bot may read any game state it needs. None of that reaches the agent's models. The agent sees a bot only as it appears on screen and in chat.
- `liveeval` matches the player name exactly, so `tb_lamo` is never scored as `lamo`.
- A bench task's bot is started, whitelisted, placed and stopped by the evaluator ("Bench tasks" below).

## Early-game tasks

Two tasks measure a first stretch of play for the agent and for a human on the same footing: **Make a crafting table.** and **Make a stone pickaxe.** The agent sees those words as its objective and nothing else. The scene and the scoring are the evaluator's (`liveeval/src/early-game.ts`, `liveeval/src/scene.ts`).

The spec's `seconds` replaces the time cap (600 s for `table`, 1800 s for `pickaxe`).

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

Before the contestant starts the evaluator parks the player, heals it, sets noon, clear weather and peaceful, sets survival, clears the inventory, revokes every advancement and puts the player on the start pose. It then checks that the player holds none of the six milestones below and stops with `StartNotClean` if it does (a clear that did not take would score a stale advancement as done). After the settle pause, for the programming agent in every run kind (early game, reach, bench, free play), the evaluator presses Respawn if the death screen is open, then closes any screen the agent's client has open (`close_screen` through the set's bridge's control session) and stops if the client does not show the game afterwards, so a screen the previous run left open never swallows the agent's first inputs (#219). A human's client is their own ("A human player"). The spawnpoint is set to the start and put back at the end (a test name that is offline then cannot take it back: its record is dropped and it keeps the scene's spawnpoint, which is harmless for a throwaway name; the agent's player keeps its record and gets the spawnpoint at the next restore), the region is saved and restored, and dropped items inside it are removed at the restore. `immediate_respawn` is off during the run for the agent and the human alike: a death shows the death screen, the programming agent's runtime presses Respawn (`sandbox/README.md`, "Deaths") and a human clicks it. The `deaths` scoreboard counts each death for the result. The inventory is cleared again when the run ends, so no later run starts with what this one made; advancements are **not** restored, and the player is left in survival at the arena spawn. When a human plays, the agent's player (`lamo`) is parked in the box corner (`PARK_POSE`, where no scene places anything, so it stays in the box but out of the way) for the run and sent to the arena spawn afterwards. That is why a human never plays as a real player (next section).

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

Once the run has ended and been scored, the evaluator tells the agent the run is over (SIGUSR1) and waits up to 660 s while it has its post-run turn (`sandbox/README.md`, "The post-run turn") and exits; it skips this after a planned kill or Ctrl-C, and Ctrl-C during the wait ends it and keeps the score. A rate limit in the post-run turn does not make the run invalid: `unresumed_wait` is read before it, and `rate_limited_calls` leaves out what started in it. Then the agent is stopped (SIGTERM, then SIGKILL after 10 s if it is still running), so its counts include the post-run turn, and the arena is put back even when stopping it fails. After a scored run, what its agents left in `/work/skills` and `/work/notes` (and a team's `/team/tools`, `/team/notes` and homes) is kept in the spec's library, else `~/lamo/library`, as candidates (RUNBOOK.md, "Library"); a missing library or a failed harvest is printed and the run's record stands. Once set-up has begun, the world is put back however the run ends: a failed set-up, an error, or a second Ctrl-C. The scoring after the run, the cleanup and the whitelist removal each use a new RCON connection, so an interrupted or failed one never carries over; `tools/src/rcon.ts` also keeps the part of a reply it has read, so Ctrl-C in the middle of one does not shift the next. The run ends at the first of: `done`, `time` (the cap), `contestant-ended` (the agent exited by itself; one last poll counts), `stopped` (Ctrl-C; the score so far is kept), and for the reach task `stalled` and for a planned kill `killed` (sections above).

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
| `tokens` | `input`, `output`, `cache_read` and `cache_write` tokens of the turns, the compaction summaries and the model calls below, summed |
| `model_calls` | The turns as `mind`, the summary requests of the main conversation's compactions as `compaction` (absent with none), and by API (`ai.generate`, `ai.decide`) the model calls agent code made that reached the route |
| `cost_usd` | The cost the turns, the compaction summaries and those calls recorded, else `null`. Calls on a route the machine declares zero-priced (`<PREFIX>_PRICE_ZERO=1`) record 0 |
| `inputs_applied`, `inputs_refused` | Game actions answered `Applied`, and those answered with a plumbing error or refused by the broker (no control). One whose application is unknown counts as neither |
| `bash_commands`, `executions`, `papercuts` | Bash command records, `execution` lines of the trace (broker connections of agent code that ended), and lines of `papercut.jsonl` |
| `idle_s`, `last_turn_s`, `quiet_s`, `nudges` | From the agent's manifest outcome: the seconds with no turn of the main conversation and no bash command running, in all; when the main conversation's last reply before the post-run turn came, in seconds from the agent's start (`null` with none); the seconds stopped, with the turn ended and no bash command or program connected to the broker; and how many nudges it got at those stops (`sandbox/agent-docs/HARNESS.md`, "Stops"). Not in a killed run. The code metrics' `idle_s` below counts from the trace instead, and also counts a program running as busy |
| `client_frames` | Recording the client's screen (`docs/LOGS.md`, `client-frames/`): `frames` and `bytes` kept, `busy` polls the bridge answered 429, and `failed` polls. Runs from before the TypeScript evaluator also have `cpu_s`, the poller thread's CPU seconds |
| `rate_limited_calls` | Turns that failed with a 429, 529 or overload error, and model calls whose last answer was a 429 or 529. Refusals waited out are not counted |
| `rate_limit_waits`, `rate_limit_wait_s` | The refusals waited out (429 or 529: the `rate-limit-wait` lines of `records/rate-limits.jsonl`) and the seconds those waits lasted in all, as the evaluator read the lines before the run ended. They do not make a run invalid |
| `agent_outcome`, `agent_cmd`, `agent_args`, `status` | `agent_outcome` is the agent's manifest outcome: `time` (its own cap), `finished` (the evaluator told it the run was over), `stopped`, `rate-limited`, `spend-capped` (its model calls reached the spend cap), `interrupted` after a planned kill and its reconcile, and `null` when the evaluator stopped or killed it and nothing wrote one; a `failed` outcome or no records fails the run. `status` is `ok` or why the run is not a valid score ("Validity" above); a human's run is judged on its client options and world only. `client_options_changed` lists those settings |

The server's telemetry for the run (`server.jsonl`, `docs/LOGS.md`) is kept next to the result: the agent's player's position every server tick, deaths and damage, from before the contestant starts until before the player is sent back. A run that fails or is stopped by a second Ctrl-C keeps it too: stopping the plugin's run and copying the file is a finalizer that cannot be interrupted. `server` in the result says whether it was recorded (`ok`, or `unavailable:` and why) and holds the clock offset (`clock_offset_s`, server clock minus this machine's) that puts its times on this machine's clock. The plugin tracks only the set's player, so a human's run has no samples. The run viewer draws the path and heatmaps from it (`run-viewer/README.md`).

### The agent

The contestant is the programming agent (`liveeval/src/programming-agent.ts`): `bun --env-file=../.env src/cli.ts agent --config agent-spec.json` from `sandbox/`, on the spec's set's bridge, player and server, with the task's objective and cap. Its main loop's model is the spec's `agent.model` of its AI config: by default `main`, `claude-opus-5-5` on `anthropic`, paid at list price unless the root `.env` declares `ANTHROPIC_PRICE_ZERO=1`. Each alias may set `effort` to `low`, `medium` or `high`, with the main loop defaulting to `medium`. Non-default effort is part of the recorded model and comparison condition. A bad AI config is refused when the spec is read.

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
| `plumbing_errors` | Per kind, the executions whose game requests met it: answered with it by the bridge (or an unknown application) or refused by the broker (each broker refusal code is named by the SDK's kind for it, `refusalKind` in `mcsdk/src/refusal.ts`: `no-control` is `NoControl`, `bad-request` `BadArgument`, `read-off` `ReadOff`; a code with no kind of its own is counted under the code). A request refused for its arguments (`bad-request`, named `request` in the trace) counts as `BadArgument`, whatever it asked for; one that is not JSON or has an unknown kind is left out. This counts executions that met an error, not the programs that ended with one (`programs_ended`) |
| `programs_ended` | Per way the execution's program ended: the broker's `endedBy` when it was the run's end (`run-ended`) or a flood of refusals (`refusal-limit`), `interrupted` for an execution `reconcile` marked, else for a program that hung up, how its bash command ended when it was the command's last program: `exit N`, `signal N` (an exit code of 129 to 192), `timed-out`, `aborted`, `run-ended` or `failed`; `unknown` for an earlier program of a command that ran several, a program with no bash record in the played window, and a trace from before `endedBy`. Absent in records from before it |
| `main_turn_s`, `ai_call_s` | Seconds with the main model in a turn of its own conversation (`turn_s` also counts forks' and tasks' turns); seconds with at least one AI call from code in flight. Both are wall-clock time over the played window, pauses of a rate limit included. Absent in records from before them |
| `time_share` | Per `main_turn`, `bash`, `compaction` and `game_action`, the share (0 to 1) of the played window's length that the main conversation's turns, bash commands, compaction summaries and game actions covered, each counted once where its own spans overlap. The kinds overlap each other (a command runs while the model is in a turn), so the shares do not sum to 1. A `bash` span runs from the command's start to its end, so an async command counts while it runs. Absent in records from before it |
| `model_latency` | Per `main_turn` (the main conversation's turns) and `ai_call` (`ai.generate`, `ai.decide` and `ai.fork` lines), `{count, p50, p90, p99}` of the line's `latencyMs` at nearest rank, in milliseconds, over the played window; a stage with no sample is left out. Where the provider gives its own timing (Cerebras `time_info`), `main_turn_queue` and `ai_call_queue` are the same percentiles of the span's `providerTiming.queueMs`, the provider's queue time, which `latencyMs` includes. Time to first token is not recorded: pi-ai gives a message its duration only. Absent in records from before it |
| `ai_calls` | `ai.generate`, `ai.decide` and `ai.fork` lines, including refused ones |
| `bot_calls` | Per step, the `bot.STEP` log lines `mcsdk.bot` writes for each call of `hold`, `mine`, `walk`, `gather`, `equip`, `eat`, `findSlots`, `moveItem`, `quickMove` and `craft`, refused or ended (the line has `refused`, `failed` or `endedBy`). `bot.move`, `bot.look`, `bot.aim`, `bot.interact`, `bot.gui.click` and `bot.observe` write none, and a program that ended before an unawaited step's `after` settled leaves no line for it. Absent in records from before it |
| `first_input_s`, `first_revision_s` | Seconds from the first trace line to the first game action, and to the first run of a path with a source other than the one it ran last; `null` with none |
| `papercuts` | `papercut` lines in play and after the post-run phase starts |
| `latency` | Per stage of the game actions and observations, `{count, p50, p90, p99}` at nearest rank, in milliseconds (`fps` in frames per second); a stage with no samples is left out ([LOGS.md](LOGS.md), "Latency"). Absent in records from before it |

`bench report` adds, per condition, the mean of `executions`, `distinct_programs`, `reruns`, `lines_left`, `game_requests`, `program_s`, `turn_s`, `idle_s`, `main_turn_s`, `ai_call_s`, and from `model_latency` the turns and calls (`main_turns`, `ai_calls`) and their p50 and p90 in ms (`main_turn_p50_ms`, `main_turn_p90_ms`, `ai_call_p50_ms`, `ai_call_p90_ms`) and the four time shares (`main_turn_share`, `bash_share`, `compaction_share`, `game_action_share`) over its runs that have `code`; each is the mean over the runs that have it, so a condition's slow model shows next to its score.

### Comparing agent versions

Each run writes `run.json`, the run record ([LOGS.md](LOGS.md), "The run record"), and `result.json` is written from it. A run that fails once its directory is made (`RunFailed`, `StartNotClean`, an RCON error, an agent's records that cannot be read after the run) still writes a record, with the error and no score; one stopped by a second Ctrl-C writes one of type `Interrupted`. `bun run liveeval history` lists the tasks that have records and how many runs each has. `bun run liveeval history early_game-3/pickaxe` prints one row per task version (scene, objective and cap), agent version (commit, tracked diff and untracked files) and trial description (set, server and client versions, renderer, frame size and FOV, the agent's image id, models, tools, limits and pause policy, the verifier and the restoration; [LOGS.md](LOGS.md), "The run record"), in the order each first ran: `attempts`, `failed` attempts, `valid` runs and `completed` runs, the completion rate over valid runs, `median_completed_s` and the best time to done over completed valid runs, and the first and last start. The `trial` column is the description's hash, `unknown:` and the fields not known, or `none` for a record without one. A run whose agent version or trial description is not known, in whole or part, gets a row of its own. The `settings` column shows frame size, models, switches and flags. `--runs DIR` reads another runs directory.

`bun run liveeval export-harbor RUN_DIR... --out JOB_DIR [--include-raw]` writes the runs that have a `run.json` as one Harbor job, and names the others with the reason; the mapping and what it leaves out are in [LOGS.md](LOGS.md), "Harbor export". `harbor view` takes the directory above `JOB_DIR`. `harbor-check` checks an export with Harbor's own Python code (`liveeval/harbor_check.py`, ADR-0046), in an interpreter that has the pinned release (`HARBOR_VERSION` in `liveeval/src/harbor-export.ts`), or through `uv run` without `--python`. The Harbor test of `liveeval/test/harbor-export.test.ts` runs when `HARBOR_PYTHON` names such an interpreter:

```sh
uv venv -p 3.12 ~/lamo/tmp/harbor-0.24.0 && VIRTUAL_ENV=~/lamo/tmp/harbor-0.24.0 uv pip install harbor==0.24.0
bun run liveeval harbor-check JOB_DIR --python ~/lamo/tmp/harbor-0.24.0/bin/python    # Harbor's models, stats and viewer API; exits 1 on a problem
(cd liveeval && HARBOR_PYTHON=~/lamo/tmp/harbor-0.24.0/bin/python bun test test/harbor-export.test.ts)
```

### A human player

A spec's `human` takes a test name only: `human_` and 1 to 10 lowercase letters or digits (`human_a`). Any other name is refused with the reason, because a run clears the player's inventory and advancements and does not give them back, and a real player's progress must not be lost. The server is offline-mode, so any name works once it is whitelisted.

Over RCON the run holds the arena lock, adds the name to the whitelist unless it is already there, and removes it at the end (also when the run fails) only if the run added it. The server enforces its whitelist, so the removal kicks the player. A failed removal is printed and the score is kept. If the evaluator is killed outright (SIGKILL, power loss) the name stays whitelisted: run `whitelist remove <name>` over RCON by hand. Before anything else the run prints the steps to stderr:

1. Connect to `MC_SERVER_HOST:MC_SERVER_PORT` from `run/site.env`, with the username shown (offline mode: no account, any launcher, Minecraft 1.21.11).
2. The objective, in the task's own words.
3. The run starts when the name is on the server. It waits up to 300 s for that and ends with `PlayerOffline` if nobody joins. It then clears, builds and starts as above, and ends when the task is done, the time is up, or at Ctrl-C.

The person plays on their own client, which the evaluator neither reads nor drives: the set's bridge is the agent's client, so a human run needs no bridge and leaves the agent's client as it is. Getting the client ready is the person's part: close any open screen (inventory, chat, pause menu) and click Respawn on a death screen once the objective shows in chat, before playing.

## Bench tasks

The bench (#144) is a set of short tasks on natural terrain, most of which need a model to perceive something: animals, colours, a player who talks, a count, a village. `liveeval/src/bench-tasks.ts` holds them as data, `liveeval/src/runner.ts` runs them.
### The task world

A task is played in a second world on the set's server, `bench_task`, beside the main world, which stays the lobby. The telemetry plugin creates, loads and unloads it (`/lamo world`, `server-plugin/lamo-telemetry/README.md`), so a server needs that plugin build, loaded at a restart, before the bench runs on it.

Each task has a template: a world from a seed that meets the task's criteria round a start (forest, stone, open grass or a village bell out of sight), with the world spawn on the start, a world border 16,000 blocks wide centred on it, clear weather that stays, and the 128 blocks round the start generated. `bun run liveeval bench template T3` draws seeds and scans them on the set's server until one meets the criteria, then saves the world to `<templates>/T3/world/` and its record, with the seed, the start and the sha256 of the files, to `<templates>/T3/template.json`. Every seed tried is a line of `<templates>/scan.jsonl`. `<templates>` is `MC_BENCH_TEMPLATES`, else `bench-templates` beside the set's server directory, which every set on server-box shares (`~/lamo/bench-templates`). Templates are generated data, not in git. `--seed S` makes one from a known seed, and `--as T3-heldout` keeps a second (held-out) seed under its own name, played with the spec's `play.template` `T3-heldout`. `bench template free --as NAME` makes a template for free play, whose criteria are none.

A run puts the task world back from the template: it unloads the world without saving, checks the template's files against the sha256 in its record (and refuses to start on a template that changed), copies them over the world's folder and loads it. Chunks the run made outside the template are thrown away and come back the same from the seed. The task world has its own paired Nether and End, `bench_task_nether` and `bench_task_the_end`. Portals stay inside that trio. Each reset removes the sibling folders and generates them anew from the template seed; they are not saved in templates. Cleanup evacuates all three before unloading them. No server restart. The evaluator copies the folders itself, so it runs on the server host, as on server-box.

Natural mob spawns, weather that a task does not fix and mob AI stay random.

### Running a task

```sh
bun run liveeval bench tasks                     # the tasks, caps and objectives
bun run liveeval bench template T3               # once per task (and per held-out seed)
bun run liveeval run t3.json                     # a spec with "play": { "kind": "bench", "task": "T3", "seed": 7 }
bun run liveeval bench restore                   # take down a task world a dead run left up
bun run liveeval bench report logs/runs/*bench*    # success rate, censored time, peak rate per task
```

A run takes the set's arena lock, puts the task world back, sets its rules (difficulty, time of day, whether the day passes, mob spawning), runs the setup of the run's draw round the start (animals, sheep of chosen colours, a pen of cows, a bell), brings in the task's test bot, puts the player on the start with nothing but the task's kit, and starts the contestant with the objective. It ends when the verifier says the task is done (or `answered`, `overshot`, `died`), at the cap, or when the contestant ends. Then the player goes back to the main world's spawn with nothing, the bot leaves, and the task world is unloaded without saving.

The draw is seeded by `<task>:<run seed>` (`liveeval/DRAW_RANDOM.md`), as scenes are: the same run seed plays the same task again, and a program that passed one draw does not pass every draw.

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

Other tasks are peaceful at noon, and the day does not pass, so the light a run starts in stays. The objective is in the agent's first message, labelled `Objective:`, a few plain words with no hint. Nothing the evaluator reads reaches the agent.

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

## Respawns

The evaluator sees to every respawn of a tracked player during a run, for every play kind, through the telemetry plugin (`server-plugin/lamo-telemetry/README.md`, "Safe respawns"): the player respawns where no hostile mob is within 16 blocks when the world has such a place within 96 blocks of the spawnpoint, else at the place farthest from the nearest one. The agent is told nothing of it. Each respawn is a `respawn_guard` record in `server.jsonl`.

A spec's `play.respawn_protection_s` (bench and free play; off unless the spec gives it, so no run is protected by default) also gives the player Resistance V for that many seconds after each respawn, up to 60. It is a task rule: the record's task section has `rules: { respawn_protection_s }` and the task version digests it, so a protected run never compares with an unprotected one. The evaluator sets it with `/lamo respawn protect SECONDS` once the contestant has started, and the plugin clears it when the run stops.

## Replays

When the run's server set records replays (`MC_REPLAY_PORT`, RUNBOOK.md, "Replays of a set"), a scored run ends by cutting each player's replay of it from the recording proxy's spool into `logs/runs/RUN_ID/replays/PLAYER.mcpr`. A team run puts each player's into that player's own run directory, `logs/runs/RUN_ID-PLAYER/replays/PLAYER.mcpr`, beside the record that names it. The window opens as the run directory is made, before the setup, and closes when the run ends, before the players are taken back.

A replay holds the connection's header (login, configuration, the play Login and what the server sent before the first chunks), the player list changes before the run, then everything from the first Respawn in the window, the setup's move into the task world, to the window's end. Without a Respawn in the window it starts at the window's start. Its time 0 is the window's start, the `date` in its `metaData.json`. The run record names it in `recordings.replay`: `file` relative to the run directory, `bytes`, and `sources`, the connection's files it was cut from (more than one when the run spans a new part of the connection). A set without the switch, a failed run, or a player with no connection in the window has no `recordings.replay`; a cut that fails is reported on stderr and does not fail the run. A replay is never shown to a model. The run viewer shows the player's GUI from it (`run-viewer/README.md`, "GUI").

## Free play

`"play": { "kind": "free", "objective", "template" }` plays the objective on a template's natural terrain, in the task world as a bench run does ("Bench tasks"), with the game's own rules: normal difficulty, mobs, the day passing from noon, nothing carried, more than one life. A free play's `play.rules` may replace those defaults with the bench tasks' `Rules` fields: `difficulty`, `time`, `daylight_cycle`, `mobs`, `kit` and `one_life`. The rules are recorded in its spec and task version. `play.respawn_protection_s` (1 to 60, also on a `bench` play; left out for none) gives the player Resistance V for that many seconds after each respawn ("Respawns" below). Without `advancement` nothing scores it and it runs to its cap; with one it is done when the player has it (`minecraft:end/kill_dragon` for the dragon). Its task id is `free/TEMPLATE`, and its version digests the template, the objective, the verifier and the cap. `bench template free --as NAME` makes a template for it. The objective's words are all the agent is told; a spec's `reminder_every_s` sends the player the time left as a server message.

## The reach task

A spec's `"play": { "kind": "reach", "seed" }` builds a `cliff_ledge` scene (`liveeval/src/scene.ts`): a stone platform 4 high with a pit 2 deep across the straight line from the start to a 2x2 gold block, the pit's far row 1 deep so a player who falls in can climb out. The objective is **Walk to the gold block.** and nothing else. The run, the region and its restore, the player's preparation and every result field are those of an early-game run ("Running a task" below); this section says only what differs.

The evaluator reads the player's position every 0.2 s (`liveeval/src/reach.ts`). Distances are to the gold's centre on the ground plane.

- **Done**: the feet stay at ground level (no lower than half a block under the platform's top) within 2.5 blocks of the gold for 1 s. `time_to_done_s` is the first sample of that stay.
- **Stalled**: no progress for `play.stall_s` seconds of play (default 60). Progress is any new least distance from the feet to the centre of the gold's top face, so slow steady walking toward it counts, and so does climbing out of the pit; standing, jumping on the spot or walking back and forth over ground already covered is none. The run ends with `end` `stalled`. The default leaves the agent time to read its SDK and write a first program before it moves; a long stall shorter than the bound is only in the evaluator's `server.jsonl`.
- **Falls**: a drop more than 1.5 blocks under the platform's top, until the feet are back at its top. One fall into the pit counts once however often the player jumps in it.

The result has `milestones` `{}` and a `reach` entry: `start_distance`, `min_distance` and `final_distance` (blocks, `null` when the run ended before the first sample), `last_progress_s`, `falls` and `stall_s`, the bound it ran with. The trial description's `verifier` is the reach scoring's version with the stall bound in it, so runs with different bounds never compare. The default cap is 180 s.

## Kills mid-run

A spec's `kill_at_s: SECONDS` sends SIGKILL to the agent's process group after SECONDS of play, the agent's runtime and broker with it, so nothing of the run gets to clean up, and then runs `bun src/cli.ts reconcile` on the agent's run (`sandbox/README.md`, "Stop and reconcile"), which ends its control session, removes its containers and marks its open bash commands, executions and manifest interrupted. Its stderr is kept as `reconcile.stderr.log`. The run then ends with `end` `killed` and the arena is put back as after any other end. A planned kill is an expected end, not a failure: the run is scored, `agent_outcome` is `interrupted` (or `null` if reconcile could not mark the manifest), and its `status` stays `ok`.

The time is seconds of play, as the scored times are, so a rate-limit pause puts it off; the kill goes at the first poll at or after its time. It is not for a `human` run. The agent is told nothing of the plan: the trial description lists it under `interventions` (so a run with a plan compares only with runs with the same plan), and the result's `interventions` says what the kill did: `sent_s`, `signal` and `reconcile` (`exit_code`, and `settled`, the JSON reconcile printed). Nothing resumes a killed run: starting again is a new run.

## Results

Results are dated files in `results/`, frozen and never edited; a new test gets a new file. The client's FOV went from 70 to 90 on 2026-10-15 (ADR-0004): do not pool runs from before that date with later ones. Frames from server-box's Mesa renderer differ from the M4's: compare a new result with a baseline rerun on server-box, not with old M4 runs. Results up to 2026-10-24 are mostly the controller agent's (tag `controller-agent-final`); its test switches and what live runs showed for each are in `results/2026-10-23-test-switch-evidence.md`. Results of 2026-10-09 and 2026-10-10 are in history/live-results-2026-10-09.md.
