# Stack

Server, client and bridge. Commands live in `../RUNBOOK.md`.

## Server

Paper 1.21.11 build 132, started by `server/run.sh`. The script pins the build and its sha256.

| Setting | Value |
| --- | --- |
| Host | the server host, started with `server/run.sh` (over ssh when `MC_SERVER_SSH` is set), Java 21 |
| Address | `MC_SERVER_HOST:MC_SERVER_PORT` from `run/site.env` (a tailnet address), offline mode, whitelist enforced (`lamo` and the names added over RCON) |
| Java flags | Aikar's flags, `-Xms256M -Xmx1536M` |
| View and simulation distance | 6 |
| RCON | `MC_SERVER_HOST:MC_RCON_PORT`; host, port and password in `run/site.env` (untracked, see `run/site.env.example`) |
| Idle kick | off (`player-idle-timeout=0`) |

Paper settings and the reason for each are in `../server/PAPER_CONFIG.md`.

`tools/mc.sh up` also clears leftover forceloaded chunks and sets noon, clear weather, peaceful, no mob spawns, and frozen time and weather. It puts `lamo` at the spawn, 900.5 77 101.5.

## Server telemetry

The `lamo-telemetry` plugin (`../server-plugin/lamo-telemetry/`, installed by `tools/mc.sh sync-server`, loaded at server start) writes what happens to `lamo` to JSONL on the server: a position sample every tick during a run, plus damage with cause, deaths, respawns, teleports, game mode changes, inventory open and close, joins and quits, chat, commands and block changes. It is for the evaluator only, like RCON. The agent never sees it.

- Runs are marked over RCON: `lamo run start <id>`, `lamo run stop`, `lamo run status`. Each run is one file, `plugins/LamoTelemetry/runs/<id>.jsonl` on the server host.
- `liveeval/` marks every run and pulls the file over the server host's ssh target (`MC_SERVER_SSH`), or reads it on disk for a server on the client machine. The plugin opens no port. Format and event list: `../server-plugin/lamo-telemetry/README.md`.
- Cost: about 55 us of main-thread time per tick (`../server-plugin/lamo-telemetry/README.md`, "Overhead").
- A run left open by a dead process is closed by the next `liveeval` run. The server needs a restart to load a changed jar. Restart it only while holding its arena lock, `run/servers/HOST-PORT/arena.lock` (see LIVE_TESTS.md).

## Client

A hidden Fabric 1.21.11 client with Sodium, Lithium and the `lamo` mod. The instance is `client/sodium-min` on a Mac, `run/client/<name>/instance/` for each set on a Linux host (built by `tools/src/setup-instances.ts`, not tracked). The window guard is in `tools/guard/`.

| Setting | Value | Source |
| --- | --- | --- |
| Frames | drawn on demand on a 120/s loop, at least 5/s; VSync off (30 FPS cap with on-demand drawing off, and on VulkanMod) | `render_on_demand` in `config/lamo.json` (`mod/README.md`), `client/options.template.txt` |
| Render and simulation distance | 6 | `client/options.template.txt` |
| Window | 854x480 | `client/options.template.txt` |
| Java flags | `-Xms64M -Xmx640M -XX:+UseParallelGC -XX:ParallelGCThreads=2 -XX:TieredStopAtLevel=1 -XX:TrimNativeHeapInterval=5000` | `CLIENT_JVM` in `tools/src/make-launch-cmd.ts` and `client/linux/run.sh` |
| Captured frames | the window's size (`size=source`) | `sandbox/src/bridge/bridge-port.ts` |

## Bridge

An HTTP server inside the client mod, on loopback at the set's port (8766 for `lamo`). The config `tools/src/setup-instances.ts` writes needs the set's token; a LAN bind also needs an allowlist (`../mod/README.md`, "Config"; `../RUNBOOK.md`). The mod README lists every endpoint. In outline:

- `GET /frame` returns the newest frame (PNG or JPEG, `size=source` for the full size) with frame id, screen id, age and `Server-Timing` headers.
- `POST /input` takes hold, tap, look, `release_all` and a `click` at a point of the open screen (ADR-0039), inside a control-session envelope (ADR-0013). It answers 202 (queued); `GET /control/status` says which inputs the game thread applied or refused. If no `/input` arrives for 3 s, the mod releases every key.
- `GET /chat` and `POST /chat` read the chat the client received and send the agent's messages (ADR-0024).
- `/screen`, `/stats` and `/health` report the open screen and HUD, timing and status.
- `/height-grid`, `/crosshair` and `/entities` answer for one frame (`?frame=N`), only for the helpers a run enables in its spec's `agent.reads` (`../sandbox/README.md`, "Helper reads"; ADR-0030).

The API never returns coordinates, exact distances or server state. What it says about blocks and entities is what the frame shows.

## Watch as a spectator

Spectators do not appear in `lamo`'s screenshots.

1. Join the server (`MC_SERVER_HOST`, port 25565) with Minecraft Release 1.21.11, from a machine on the tailnet. The name must be on the whitelist.
2. Over RCON, run `gamemode spectator <name>`, then `spectate lamo <name>`. Use `bun tools/src/rcon.ts "<cmd>"`.
