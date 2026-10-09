# lamo-telemetry

A Paper plugin that records what happens to the agent player on the server. It is evaluator data only, like RCON. Nothing from it ever reaches the agent.

Paper 1.21.11, Java 21, Gradle 9.2.1 (wrapper). No other dependencies.

## Build and install

```sh
./gradlew --no-daemon test jar      # build/libs/lamo-telemetry.jar, same sha256 on every build
tools/mc.sh sync-server             # from the repo root: build, copy to the VM, verify the sha256, install
tools/mc.sh down && tools/mc.sh up  # Paper loads plugins at start
```

`sync-server` copies the jar to `plugins/lamo-telemetry.jar.new`, compares the sha256 on both sides, then renames it into place. It also copies `client/player_name.txt` to `plugins/LamoTelemetry/player_name.txt`. The plugin tracks the names in `config.yml` `players`, or that file when the list is empty.

## Commands

Console and RCON only (permission `lamo.admin`, default op; the tracked player is not an op). Every reply is one JSON line with `ok`.

| Command | Effect |
| --- | --- |
| `/lamo run start <id>` | Opens `runs/<id>.jsonl`. Refuses a second open run and a reused id. The id matches `[A-Za-z0-9][A-Za-z0-9._-]{0,79}`. Reply has `server_ms` and `tick`. |
| `/lamo run stop` | Writes `run_stop`, flushes and closes the file, then replies with the event count, bytes, counts by type, dropped records and the capture cost. The file is complete when the reply arrives. |
| `/lamo run status` | Run state, queue length, dropped records, tracked players, `server_ms`, `tick` and the main-thread capture cost. |

## Output

Data folder: `plugins/LamoTelemetry/` in the VM.

- `runs/<id>.jsonl`: every event while a run is open. One file per run, never overwritten.
- `idle.jsonl`: discrete events (not tick samples) outside any run. Rolls over to `idle.1.jsonl` at 10 MB.

Every line has `tick` (server tick), `ms` (epoch ms on the server clock), `player` (null for run markers), `type`, then the event's fields.

| `type` | Fields |
| --- | --- |
| `run_start`, `run_stop` | `run`, `tracked`, `sample_every_ticks`, `plugin_version` / `reason` |
| `tick` | `world`, `x`, `y`, `z`, `yaw`, `pitch`, `on_ground`, `sprinting`, `sneaking`, `feet` and `below` (block types), `in_lava`, `in_water`, `in_fire` (feet in a fire block), `fire_ticks`, `health`, `fall_distance`. Every `sample-every-ticks` ticks, only during a run. |
| `move_block` | `from`, `to` (block coordinates), `to_block`. Each move that crosses a block, only during a run. |
| `damage` | `cause`, `amount`, `final_damage`, `cancelled`, `damager` (when an entity did it) |
| `death` | `cause`, `message`, `keep_inventory`, `at` |
| `respawn` | `reason`, `bed`, `anchor`, `at` |
| `teleport` | `cause`, `from`, `to` |
| `gamemode` | `mode`, `cause` |
| `inventory_open`, `inventory_close` | `inventory` (type), `cancelled` / `reason`. The player's own inventory opens on the client only, so only its close reaches the server. |
| `join`, `quit` | `at`, `mode` / `reason` |
| `chat`, `command` | `message` / `command` |
| `block_break`, `block_place` | `block`, `x`, `y`, `z`, and `replaced` for places |

## Design

- Handlers read values and enqueue an `Event`. Nothing else runs on the main thread. A single writer thread formats the JSON and writes through a buffered writer, flushing every 200 ms.
- Run start, stop and the events between them travel in one queue, so a run file holds exactly the events enqueued between the two commands. `stop` waits for the writer (at most 5 s) before it replies.
- A full queue (`queue-capacity`, default 200000) drops new records and counts them. It never blocks the server. The `dropped` count is in the stop reply.
- `capture.mean_us` in `status` and `stop` is the main-thread time spent in the tick sampler and the block-crossing handler, per call.

## Fetch

`agent/live_eval.py` marks each run over RCON and pulls the file over the VM's ssh target (`MC_SERVER_SSH` in `run/site.env`):

```sh
ssh <target> cat clef-server/server/plugins/LamoTelemetry/runs/<id>.jsonl
```

This adds no listener, port or token. RCON replies are cut at 4096 bytes, too small for a minute of 20 Hz samples, so RCON carries only the commands and short JSON replies.

## Tests

`./gradlew test` covers the JSON writer, run ids, command parsing, the tracked-player list and the recorder (ordering, completeness at stop, idle routing, refusal of reused ids, dropping when full).
