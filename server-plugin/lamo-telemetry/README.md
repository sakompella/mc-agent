# lamo-telemetry

A Paper plugin that records what happens to the agent player on the server, and makes the evaluator's task worlds. Its records are evaluator data only, like RCON. Nothing from them ever reaches the agent.

Paper 1.21.11, Kotlin 2.4.21 on JVM 21 (ADR-0025), Gradle 9.2.1 (wrapper). JSON encoding uses Gson from Paper. The only additional runtime dependency is `kotlin-stdlib`. The jar does not bundle it: `plugin.yml` lists it under `libraries` and Paper downloads it from Maven Central (through Paper's default mirror) the first time the plugin loads, then keeps it in the server's `libraries/` folder. The server needs outbound HTTPS once.

## Build and install

```sh
./gradlew --no-daemon test jar      # build/libs/lamo-telemetry.jar, same sha256 on every build; tests run on JDK 25 (Hegel)
./gradlew --no-daemon detektMain detektTest   # lint with ../../detekt.yml; `check` runs it too, and the compiler treats warnings as errors
tools/mc.sh sync-server             # from the repo root: build, copy to the server host, verify the sha256, install
tools/mc.sh down && tools/mc.sh up  # Paper loads plugins at start
```

`sync-server` copies the jar to `plugins/lamo-telemetry.jar.new`, compares the sha256 on both sides, then renames it into place. It also copies `client/player_name.txt` to `plugins/LamoTelemetry/player_name.txt`. The plugin tracks the name in that file, and the players a run names at its start while it is open.

## Commands

Console and RCON only (permission `lamo.admin`, default op; the tracked player is not an op). Every reply is one JSON line with `ok`.

| Command | Effect |
| --- | --- |
| `/lamo run start <id> [<player>...]` | Opens `runs/<id>.jsonl`. Refuses a second open run and a reused id. The id matches `[A-Za-z0-9][A-Za-z0-9._-]{0,79}`. Each player named (a team run's players, `docs/LIVE_TESTS.md`, "Team runs") is tracked too until the run stops: recorded, and guarded at respawn. Reply has `server_ms` and `tick`. |
| `/lamo run stop` | Writes `run_stop`, flushes and closes the file, then replies with the event count, bytes, counts by type, and the run's dropped records and write errors (`dropped`, `io_errors`). The file is complete when the reply arrives. |
| `/lamo run status` | Run state, queue length, dropped records, tracked players, the sample period, `server_ms`, `tick`, and what runs: `plugin_version`, `plugin_sha256` (of the jar the server loaded) and `server_version` (Paper's). |
| `/lamo respawn protect <seconds>` | Needs an open run. For the rest of it, each respawn of a tracked player gives them Resistance V for `<seconds>` (0 to 60; 0 for none), as many ticks as that is at the server's tick rate at the respawn (`/tick rate`). Cleared when a run starts or stops. Reply has `protect_s`. |
| `/lamo world create <name> <seed>` | Deletes the trio's folders in the server directory, makes its three worlds from `<seed>` and saves them. Refuses while any of them is loaded. Reply has `key` (the base world's dimension, as `minecraft:<name>` for `execute in`), `folder`, `seed` and `spawn`, all of the base world. |
| `/lamo world load <name>` | Loads the trio from its folders. The base world's must hold a `level.dat`; a missing Nether or End is made from the base world's seed. Same reply. |
| `/lamo world unload <name> save\|discard` | Unloads the trio's loaded worlds, saving them or not. Refuses while a player is in any of them. Each world the server refuses to unload is named in the error; the others are unloaded all the same. `was_loaded` is false when none was loaded. |

`<name>` is a base world: it matches `bench_[a-z0-9_]{1,40}` and does not end with `_nether` or `_the_end`, so these commands never touch the server's own worlds. Each command acts on the base world's trio: the base world (`NORMAL`), `<name>_nether` (`NETHER`) and `<name>_the_end` (`THE_END`), from one seed. They are the bench's task worlds (`liveeval/src/worlds.ts`): the evaluator copies template folders over a trio while it is unloaded, then loads it. A world loads without keeping spawn chunks in memory; the evaluator force-loads what a task needs.

## Trios

The server sends a portal in any world to its own Nether, End or main world. For a world of a trio the plugin points it at the trio instead (`Portals.kt`, `PlayerPortalEvent` and `EntityPortalEvent`):

- A Nether portal leads to the trio's Nether or overworld, at the coordinates the server worked out (scaled 8:1); the server then finds or builds the portal there.
- An End portal leads to the trio's End, at the obsidian platform the server builds there. Paper runs a dragon fight in every `THE_END` world, so the dragon spawns and its death opens the exit portal.
- An entity through the End's exit portal lands at the trio overworld's spawn. A player through it respawns instead (`PlayerRespawnEvent`, reason `END_PORTAL`; no portal event fires).
- A player who respawns after a death in a trio, or after the End's exit portal, keeps the server's place when it is in the trio (a bed, an anchor or a spawnpoint there). Otherwise the player respawns near the trio overworld's spawn, never in the server's main world: as the server does at a world spawn, at a random column within the `respawn_radius` game rule of the spawn with a full block to stand on, no fluid above it and room for the player; and, unlike the server, none of those three blocks one that hurts (fire, lava, magma, a campfire, a lava cauldron, a wither rose, a sweet berry bush, a cactus or powder snow, the blocks vanilla counts as dangerous to a mob); at the spawn block itself when no column has one.
- A portal whose trio world is not loaded does nothing.

Worlds outside a trio keep the server's behaviour.

## Safe respawns

While a run is open, a tracked player who respawns in an overworld does so where no hostile mob (`Enemy`) is within 16 blocks. When one is near the place the server picked, the plugin tries 8 random standing places on each ring of radius 24, 48 and 96 blocks round it (inside the world border, nearest ring first) and takes the first with none near; with none, the one farthest from its nearest hostile mob (`SafeRespawn`, `RespawnGuard.kt`; it runs after the trio routing). A `respawn_guard` record follows each such respawn with `hostiles_near`, `moved`, `from`, `at` and `protect_ticks` (see `/lamo respawn protect`).

## Output

Data folder: `plugins/LamoTelemetry/` in the server directory on the server host.

- `runs/<id>.jsonl`: every event while a run is open. One file per run, never overwritten.
- `idle.jsonl`: discrete events (not tick samples) outside any run. Rolls over to `idle.1.jsonl` at 10 MB.

Every line has `tick` (server tick), `ms` (epoch ms on the server clock), `player` (null for run markers), `type`, then the event's fields.

| `type` | Fields |
| --- | --- |
| `run_start`, `run_stop` | `run`, `tracked`, `sample_every_ticks`, `plugin_version` / `reason` |
| `tick` | `world`, `x`, `y`, `z`, `yaw`, `pitch`, `on_ground`, `sprinting`, `sneaking`, `feet` and `below` (block types), `in_lava`, `in_water`, `in_fire` (feet in a fire block), `fire_ticks`, `health`, `fall_distance`. Every tick, only during a run. |
| `move_block` | `from`, `to` (block coordinates), `to_block`. Each move that crosses a block, only during a run. |
| `damage` | `cause`, `amount`, `final_damage`, `cancelled`, `damager` (when an entity did it) |
| `death` | `cause`, `message`, `keep_inventory`, `at` |
| `respawn` | `reason`, `bed`, `anchor`, `at` |
| `respawn_guard` | `hostiles_near` (within 16 blocks of the place the server picked), `moved`, `from`, `at` (`x`, `y`, `z`), `protect_ticks`. Each respawn of a tracked player during a run. |
| `teleport` | `cause`, `from`, `to` |
| `gamemode` | `mode`, `cause` |
| `inventory_open`, `inventory_close` | `inventory` (type), `cancelled` / `reason`. The player's own inventory opens on the client only, so only its close reaches the server. |
| `join`, `quit` | `at`, `mode` / `reason` |
| `chat`, `command` | `message` / `command`. During a run, chat is recorded for every player, tracked or not, so a test bot's question and the agent's answer are in one file in order. |
| `block_break`, `block_place` | `block`, `x`, `y`, `z`, and `replaced` for places |

## Design

- Handlers read values and enqueue an `Event`. Nothing else runs on the main thread. A single writer thread formats the JSON and writes through a buffered writer, flushing every 200 ms.
- Run start, stop and the events between them travel in one queue, so a run file holds exactly the events enqueued between the two commands. `stop` waits for the writer (at most 5 s) before it replies.
- A full queue (200000 records) drops new records and counts them, except `run_start` and `run_stop`, which it always takes. It never blocks the server. The `dropped` count is in the stop reply.

## Fetch

`liveeval/` marks each run over RCON and pulls the file over the server host's ssh target (`MC_SERVER_SSH` in `run/site.env`):

```sh
ssh <target> cat $MC_SERVER_DIR/server/plugins/LamoTelemetry/runs/<id>.jsonl
```

`MC_SERVER_DIR` is the one in `run/site.env` (`RUNBOOK.md`). When the server runs on the client machine, liveeval reads the file from disk.

This adds no listener, port or token. RCON replies are cut at 4096 bytes, too small for a minute of 20 Hz samples, so RCON carries only the commands and short JSON replies.

## Overhead

Capture takes about 55 us of main-thread time per tick (0.11% of the 50 ms tick) and a 60 s run writes about 400 KB. Inside one server process, tick time with recording on minus off was +0.04 +/- 0.03 ms with the player idle and 0.00 +/- 0.06 ms with an agent walking. `bun tools/src/plugin-overhead.ts idle|moving` measures it again: it turns recording on and off every 10 s and compares the mean of 5 s `tick query` windows.

With no run open, the sampler returns at its first line and the handlers return before reading anything.

## Tests

`./gradlew test` runs on JDK 25, because Hegel needs Java 22 or newer. The plugin itself targets 21.

`GoldenTest` compares the wire output with the files in `src/test/resources/golden/`. `GOLDEN_UPDATE=1 ./gradlew test` rewrites them, and a diff in them is a change to what `liveeval` reads.
