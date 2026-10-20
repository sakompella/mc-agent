# Stack

Server, client and bridge. Commands live in `../RUNBOOK.md`.

## Where it runs

The current setup uses three roles: the client machine runs the hidden client, the bridge and the guard; the server host runs Paper, whichever host `run/site.env` names; the inference host runs local model inference when asked. Which machine holds which role, and how to move the server, is in `../RUNBOOK.md` and `../CONTEXT.md`.

## Server

Paper 1.21.11 build 132, started by `server/run.sh`. The script pins the build and its sha256.

| Setting | Value |
| --- | --- |
| Host | the server host, started with `server/run.sh` (over ssh when `MC_SERVER_SSH` is set), Java 21 |
| Address | `MC_SERVER_HOST:MC_SERVER_PORT` from `run/site.env` (a tailnet address), offline mode, whitelist enforced (`lamo`, `owner_player`) |
| Java flags | Aikar's flags, `-Xms256M -Xmx3G` |
| View and simulation distance | 6 |
| RCON | `MC_SERVER_HOST:MC_RCON_PORT`; host, port and password in `run/site.env` (untracked, see `run/site.env.example`) |
| Idle kick | off (`player-idle-timeout=0`) |

The `lithium` and `vanilla` variants of `run.sh` still run Fabric. Paper settings and the reason for each are in `../server/PAPER_CONFIG.md`.

`tools/mc.sh up` also clears leftover forceloaded chunks and sets noon, clear weather, peaceful, no mob spawns, and frozen time and weather. It puts `lamo` at the spawn, 900.5 77 101.5.

## Server telemetry

The `lamo-telemetry` plugin (`../server-plugin/lamo-telemetry/`, installed by `tools/mc.sh sync-server`, loaded at server start) writes what happens to `lamo` to JSONL on the server: a position sample every tick during a run, plus damage with cause, deaths, respawns, teleports, game mode changes, inventory open and close, joins and quits, chat, commands and block changes. It is for the evaluator only, like RCON. The agent never sees it.

- Runs are marked over RCON: `lamo run start <id>`, `lamo run stop`, `lamo run status`. Each run is one file, `plugins/LamoTelemetry/runs/<id>.jsonl` on the server host.
- `liveeval/` marks every run and pulls the file over the server host's ssh target (`MC_SERVER_SSH`), or reads it on disk for a server on the client machine. The plugin opens no port. Format and event list: `../server-plugin/lamo-telemetry/README.md`.
- Cost. Capture takes about 55 us of main-thread time per tick. Inside one server process, tick time with recording on minus off was +0.04 +/- 0.03 ms with the player idle and 0.00 +/- 0.06 ms with an agent walking (mean of 5 s `tick query` windows, 24 to 36 per state). Measure again with `bench/plugin_overhead.py`.
- A run left open by a dead process is closed by the next `liveeval` run. The server needs a restart to load a changed jar. Restart it only while holding `run/arena.lock` (see LIVE_TESTS.md).

## Client

A hidden Fabric 1.21.11 client with Sodium, Lithium and the `lamo` mod. The instance is `client/sodium-min` (built by `client/setup_instances.py`, not tracked); `vulkan-min` and `sodium-full` are the benchmark instances. The window guard is in `tools/guard/`.

| Setting | Value | Source |
| --- | --- | --- |
| Frame cap | 30 FPS, VSync off | `client/options.template.txt` |
| Render and simulation distance | 6 | `client/options.template.txt` |
| Window | 854x480 | `client/options.template.txt` |
| Java heap | `-Xms512M -Xmx5G` | `client/make_launch_cmd.py` |
| Captured frames | 640x360 | `agent-ts/src/live/bridge-port.ts` |

## Bridge

An HTTP server inside the client mod. The agent reaches it at `127.0.0.1:8766`. The config `client/setup_instances.py` writes binds loopback only and needs the token in `run/bridge-token`; a LAN bind also needs an allowlist (`../mod/README.md`, "Config"; `../RUNBOOK.md`).

- `GET /frame` returns the newest frame (PNG by default, zlib level per request, `--png-level`) with frame id, screen id, age and `Server-Timing` headers.
- `POST /input` takes hold, tap, look, `release_all` and a `click` at a point of the open screen (ADR-0039). It answers 202 (queued); `GET /input` says which inputs the game thread applied or refused.
  - `hold_ms` (1 to 5000) releases the held keys by itself after that time.
  - `respawn` is a tap that works only on the death screen.
- `GET /chat` and `POST /chat` read the chat the client received and send the agent's messages (ADR-0024).
- `/stats` and `/health` report timing and status.
- `/screen` reports the open screen and the HUD as shown.
- `/height-grid`, `/crosshair` and `/entities` answer for one frame (`?frame=N`, with `X-Frame-Id: N` back, 503 when the mod has none for it). The agent asks for each only when its switch is on: `--height-grid`, `--crosshair`, `--entities`, all off by default (ADR-0030, `../agent-ts/README.md`). The grid includes names by default, unless `--no-grid-names` is set, asking for the names of what its rays met (`&names=1`; ADR-0030); `--grid-ahead K` (5 to 10, needs `--height-grid`) asks for K columns ahead instead of 5 (`&ahead=K`, after `names`; `../mod/README.md` "How far ahead"). The mod computes one only while someone asks for it.
- Watchdog. If no `/input` arrives for 3 s, the mod releases every key.

The API never returns coordinates, exact distances or server state. What it says about blocks and entities is what the frame shows: ground heights, the name of what is under the crosshair and the kinds of entities in view, with distances in whole blocks up to 12.

## Watch as a spectator

Spectators do not appear in `lamo`'s screenshots.

1. Join the server (`MC_SERVER_HOST`, port 25565) with Minecraft Release 1.21.11, from a machine on the tailnet. The name must be on the whitelist.
2. Over RCON, run `gamemode spectator <name>`, then `spectate lamo <name>`. Use `bench/rcon.py "<cmd>"`.
