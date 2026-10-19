# Stack

Server, client and bridge. Commands live in `../RUNBOOK.md`.

## Where it runs

The server runs on `server-box` (NixOS, x86_64), started over ssh with `server/run.sh`; the M5's Linux VM (`mac-b-vm`) and the M4 are the other hosts. See `../RUNBOOK.md` for commands and how to switch. The hidden client and the bridge run on the M4 (`mac-a`, 32 GB; see [ADR-0002](adr/human-approved/0002-machines.md)).

## Server

Paper 1.21.11 build 132, started by `server/run.sh`. The script pins the build and its sha256.

| Setting | Value |
| --- | --- |
| Host | `server-box`, `~/lamo/server/server`, `server/run.sh` over ssh (no systemd unit), OpenJDK 21.0.12.1 from the nixpkgs revision pinned in `server/run.sh` |
| Address | `100.64.0.7:25565` (Tailscale only), offline mode, whitelist enforced (`lamo`, `owner_player`) |
| Java flags | Aikar's flags, `-Xms256M -Xmx3G` |
| View and simulation distance | 6 |
| RCON | `100.64.0.7:25575`; host, port and password in `run/site.env` (untracked, see `run/site.env.example`) |
| Idle kick | off (`player-idle-timeout=0`) |

The `lithium` and `vanilla` variants of `run.sh` still run Fabric. Paper settings and the reason for each are in `../server/PAPER_CONFIG.md`.

`tools/mc.sh up` also sets noon, clear weather, peaceful, no mob spawns, and frozen time and weather. It puts `lamo` at the spawn, 900.5 77 101.5.

## Server telemetry

The `lamo-telemetry` plugin (`../server-plugin/lamo-telemetry/`, installed by `tools/mc.sh sync-server`, loaded at server start) writes what happens to `lamo` to JSONL on the server: a position sample every tick during a run, plus damage with cause, deaths, respawns, teleports, game mode changes, inventory open and close, joins and quits, chat, commands and block changes. It is for the evaluator only, like RCON. The agent never sees it.

- Runs are marked over RCON: `lamo run start <id>`, `lamo run stop`, `lamo run status`. Each run is one file, `plugins/LamoTelemetry/runs/<id>.jsonl` on the server host.
- `liveeval/` marks every run and pulls the file over the server host's ssh target (`MC_SERVER_SSH`), or reads it on disk for a server on the M4. The plugin opens no port. Format and event list: `../server-plugin/lamo-telemetry/README.md`.
- Cost. Capture takes about 55 us of main-thread time per tick. Inside one server process, tick time with recording on minus off was +0.04 +/- 0.03 ms with the player idle and 0.00 +/- 0.06 ms with an agent walking (mean of 5 s `tick query` windows, 24 to 36 per state). Measure again with `bench/plugin_overhead.py`.
- A run left open by a dead process is closed by the next `live_eval` run. The server needs a restart to load a changed jar. Restart it only while holding `run/arena.lock` (see LIVE_TESTS.md).

## Client

A hidden Fabric 1.21.11 client with Sodium, Lithium and the `lamo` mod. Files are in `client/sodium-min`. The window guard is in `tools/guard/`.

| Setting | Value | Source |
| --- | --- | --- |
| Frame cap | 30 FPS, VSync off | `client/options.template.txt` |
| Render and simulation distance | 6 | `client/options.template.txt` |
| Window | 854x480 | `client/options.template.txt` |
| Java heap | `-Xms512M -Xmx5G` | `client/make_launch_cmd.py` |
| Captured frames | 640x360 | `agent-ts/src/live/bridge-port.ts` |

## Bridge

An HTTP server inside the client mod. The agent reaches it at `127.0.0.1:8766` with the token from `run/bridge-token`. The config in use binds `0.0.0.0:8766` and allows only listed source IPs. Details and the allowlist are in `../mod/README.md`.

- `/frame` returns a PNG with frame id and age headers.
- `/input` takes hold, tap, look and `release_all`.
  - `hold_ms` (1 to 5000) releases the held keys by itself after that time.
  - `respawn` is a tap that works only on the death screen.
- `/stats` and `/health` report timing and status.
- `/screen` reports the open screen and the HUD as shown.
- `/height-grid`, `/crosshair` and `/entities` answer for one frame (`?frame=N`, with `X-Frame-Id: N` back, 503 when the mod has none for it). The agent asks for each only when its switch is on: `--height-grid`, `--crosshair`, `--entities`, all off by default (ADR-0001, `../agent-ts/README.md`). `--grid-names`, also off by default, asks the grid for the names of what its rays met (`&names=1`; ADR-0041). The mod computes one only while someone asks for it.
- Watchdog. If no `/input` arrives for 3 s, the mod releases every key.

The API never returns coordinates, exact distances or server state. What it says about blocks and entities is what the frame shows: ground heights, the name of what is under the crosshair and the kinds of entities in view, with distances in whole blocks up to 12.

## Watch as a spectator

Spectators do not appear in `lamo`'s screenshots.

1. Join `100.64.0.9:25565` with Minecraft Release 1.21.11, from a machine on the tailnet. The name must be on the whitelist.
2. Over RCON, run `gamemode spectator <name>`, then `spectate lamo <name>`. Use `bench/rcon.py "<cmd>"`.
