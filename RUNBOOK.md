# Runbook: Minecraft server on server-box, hidden client on the M4

To check the stack, run a short live eval (`python -m liveeval early_game:3 --task table --seconds 60`). Historical setup notes remain in `docs/history/`.

Current machine roles: the M4 is the client machine, server-box the server host, the M5 the inference host. Work lives almost entirely on server-box (measurements: `docs/results/2026-10-19-hp-client-test.md`).

The Paper server runs on `server-box` (NixOS, x86_64, on the tailnet), started over ssh with `server/run.sh` in `~/lamo/server/server`; there is no systemd unit there. See "Server on server-box". The M4 itself can host the server too, and "Switch the server host" says how to move. The hidden client runs on the M4 as a user LaunchAgent, `dev.lamo.mc.client`, in `gui/$(id -u)`, and joins the server over Tailscale. The agent runs on the M4 beside the client. The M5 currently runs user-approved Python inference in `~/sandbox`; this assignment is not a strict inference-host restriction.

Machine-specific values (server address, ports, RCON password, ssh command) live in `run/site.env`, which is not in git. `run/site.env.example` documents every key.

## Git hooks

Enable the tracked hooks once per clone from the repo root:

```sh
git config core.hooksPath tools/git-hooks
nix develop -c bun install
for dir in sandbox mcsdk testbots viewer; do nix develop -c bun install --cwd $dir; done
```

This sets clone-local config, not global or system config. Linked worktrees share that config. To disable the hooks, run `git config --unset core.hooksPath`.

The root `package.json` is a Bun workspace of `liveeval/`, `run-viewer/` and `tools/` with one `bun.lock`, so the root install covers all three; its `catalog` pins the versions they share. `sandbox/`, `mcsdk/`, `testbots/` and `viewer/` sit outside it with their own lockfiles. After a merge or branch checkout, the hooks run `bun install` in each of the root, `sandbox/`, `mcsdk/`, `testbots/` and `viewer/` whose `package.json` or `bun.lock` changed. File checkouts do not install. Without Bun on PATH they use `nix develop -c`. Install failures print a warning but do not fail Git; retry the named install before running code.

Pre-commit checks staged whitespace and lints staged contents in one batch per language. It checks `.ts` and `.tsx` with Oxlint, using the staged `.oxlintrc.json` and `tools/oxlint/`, Python files under `liveeval/`, `tools/`, `bench/`, `client/` and `server/` with Ruff, and `.sh` files and the tracked hooks with ShellCheck. Files are copied from the index to a temporary directory under `.scratch/`, then removed. Unstaged edits are not linted. Ruff uses the staged root `ruff.toml` with F and E9 rules. Formatting is not enforced because the Python tree does not pass `ruff format --check`. ShellCheck checks error-severity findings; the tree has existing lower-severity findings. Neither Gradle build configures a Kotlin linter, so Kotlin is not linted here.

Linters come from PATH, then `nix develop`; Oxlint also uses the root local install first. An unavailable linter prints one skip line. The dev shell supplies Ruff and ShellCheck. Run commits inside `nix develop` when the installed Oxlint needs Bun for its JavaScript plugins. Pre-commit also runs `bun run check` (the `tsrs` type check) once in each TS package with a staged `.ts` or `.tsx` file: `sandbox/` (also for `mcsdk/`, which it type-checks), `liveeval/`, `run-viewer/`, `testbots/`, `tools/` (not `tools/oxlint/`) and `viewer/` (also for `.svelte`). A type check needs the whole package, so it reads the working tree, not the index, and needs the package's `bun install`. Bun comes from PATH, then `nix develop`; without it the check prints one skip line. Tests belong in CI, not the fast pre-commit hook. No pre-push hook is installed.

Run `(cd tools && bun test test/git-hooks.test.ts)` inside `nix develop` to test the hooks against scratch Git repositories.

## Commands

```sh
tools/mc.sh up           # if the server is not running: sync-server (which builds the plugin with Gradle), then start it (run.sh over ssh, run.sh on the M4) -> wait for Done -> RCON scene -> hidden client -> wait for /health
tools/mc.sh down         # stop the client, then the server (run.sh stop; SIGTERM; Paper saves the worlds)
tools/mc.sh status       # client launchd state, server state, bridge /health, client RSS, latest guard events, any breach
tools/mc.sh logs [-f] [server|client|guard]   # server logs: console-paper.log in the server directory (over ssh, or on the M4)
tools/mc.sh reset        # put lamo back at the spawn
tools/mc.sh restart-client  # restart only the hidden client: launchctl kickstart -k on the Mac, client/linux/run.sh stop and start on Linux
tools/mc.sh sync-server [DIR]  # make a server directory from git + run/site.env: Paper jar (pinned, hash-checked), server.properties, whitelist, tracked config, lamo-telemetry jar. over ssh (the server host): copies the tracked files there first. DIR defaults to $MC_SERVER_DIR/server and over ssh can be nothing else; safe to repeat
```

`mc.sh` reaches the server host with `MC_SERVER_SSH` from `run/site.env`. Without `MC_SERVER_SSH` the server runs on the M4 instead; see "Server on the M4".

`mc.sh` runs the client as a LaunchAgent on the M4 unless `run/site.env` sets `MC_CLIENT_SSH`; then it runs on the Linux host that command reaches, through `client/linux/run.sh`. See "Client on server-box".

`up` is safe to repeat. It sets noon, clear weather, `spawn_mobs false`, `advance_time false`, `advance_weather false`.

`up` does not install the client mod. After the mod changes (`mod/`), rebuild it and the instances, then restart:

```sh
(cd mod && ./gradlew --project-cache-dir "$HOME/.cache/lamo-gradle" build) && python3 client/setup_instances.py && tools/mc.sh down && tools/mc.sh up
```

`setup_instances.py` rewrites each instance's `mods/`, `config/lamo.json` and `options.txt`. The template `client/options.template.txt` lists only the settings that differ from the 1.21.11 defaults; the game fills in the rest and rewrites `options.txt` with every setting, so `client/sodium-min/options.txt` is not tracked. If the client keeps exiting with status 1, check `run/logs/client.log`.

## Score the agent live

```sh
python -m liveeval early_game:3 --task table|pickaxe [--human human_a]   # make a crafting table or a stone pickaxe, the programming agent or a human (docs/LIVE_TESTS.md)
python -m liveeval restore               # put the arena back after a run that was cut short
python -m liveeval bench T3:7 [--human human_a]   # a bench task on natural terrain; `bench template T3` makes its world first (docs/LIVE_TESTS.md, "Bench tasks")
(cd sandbox && bun src/cli.ts reconcile ../logs/programming-runs/RUN_ID)   # settle an agent run whose runtime died; prints the restore above with its --set
```

It needs the stack up (`tools/mc.sh up`) and nothing but the standard library on the Python side. The agent runs from `sandbox/` (`docs/LIVE_TESTS.md`, "The agent"). The scene, the scoring and the arena lock are in `docs/LIVE_TESTS.md`.

The model endpoints are pairs in the repo root `.env`, as `.env.example` lists them (ADR-0007): `ANTHROPIC_*` for Claude, `OPENAI_*` for GPT and `TYPESAFEAI_*` for `ai.decide`. The agent loads that file with `bun --env-file=../.env`. A variable already exported in the shell takes precedence over the `.env` file, so do not export these variables in the shell.

## Inventory, container and crafting live check

After installing the slot-click bridge mod, run from the shared checkout with the stack already up and no other agent playing:

```sh
python tools/inventory_check.py
python tools/inventory_check.py --out logs/runs/inventory-check-unique-name
python tools/inventory_check.py --restore  # recover an interrupted inventory check
```

This scripted check makes no model calls and normally takes 10 to 30 seconds. Each state/input wait is capped at 5 seconds. It tests left-click transfers from hotbar to main inventory to a single chest and back, right-click splitting, shift-click merging, stale-screen and absent-slot refusals, and one oak log crafted into four oak planks in the inventory's 2×2 grid. The final result is checked by RCON too. The command exits 0 only on success, including cleanup, and 1 on failure.

The check takes the evaluator's arena lock, saves the arena through its normal clone/restore path, and builds a small stone floor and chest inside that box. Two barrels elsewhere inside the saved arena hold exact copies of all occupied player slots, including armor and offhand. The check records the player's pose, dimension, game mode and selected hotbar slot before clearing the inventory for the fixture. It restores those items and settings before restoring the arena. Game mode is checked from `playerGameType`, so a successful no-op is accepted. The saved hotbar selection is restored in survival before returning to the saved game mode, then verified, including spectator starts. It does not change time, weather, difficulty or spawnpoint. It assumes the English item names used by the client. No coordinates, RCON data or other privileged state goes to a model, and the script never opens F3.

Every run creates a new directory under `logs/runs/` with `frames/`, screen snapshots, `actions.jsonl`, `checks.jsonl`, evaluator-only `fixture.jsonl` and `saved-player.json`, plus `summary.json`. `--out` must name a directory that does not exist. Credentials come from `run/bridge-token` and `run/site.env`; `--bridge` and `--token-file` can override the bridge connection. Do not run from a separate worktree with its own runtime files, because the lock and recovery records must be shared.

Cleanup runs on ordinary failure and Ctrl-C. If the process is killed or the server/client disconnects during cleanup, keep `run/inventory-check.json`, the arena backup and both fixture barrels intact, then run `--restore` when the stack is healthy. Restore is repeatable after a partial item copy. The generic `python -m liveeval restore` and new arena runs refuse to restore while the inventory recovery record exists, because restoring the arena first would remove the barrels that hold the inventory copies. Run the inventory check's `--restore` first. The script refuses to start over any unrestored arena, inventory or respawn record. It does not recover unrelated live-eval records. Never delete the run logs to reset a failed check.

## Test bots

Scripted mineflayer bots that act as other players in live tests (ADR-0026). The package is `testbots/`; its README has the script API and the knockback patch note.

```sh
(cd testbots && bun install && bun run check && bun test)    # offline: a local protocol server, no game
python3 tools/rcon.py "whitelist add tb_alpha"               # a bot must be whitelisted; names start with tb_
(cd testbots && bun run live-check --name tb_alpha)          # joins the real server, chats, leaves (LAMO_SET=lamo_b for that set's server)
python3 tools/rcon.py "whitelist remove tb_alpha"            # when the test is over
```

The live check takes the server of the set `LAMO_SET` names from `tools/src/site.ts` and needs the server up (`tools/mc.sh up` starts it). It writes `logs/testbots/<UTC timestamp>-<name>/` with an events file and a summary, and exits 0 when the bot joined, chatted, heard a chat line and left. Only one live check runs at a time on the shared stack.

## Viewer

A 3D page of `lamo`'s world for the user, fed by the mod's viewer feed (`docs/VIEWER_FEED.md` turns the feed on). Details in `viewer/README.md`.

```sh
(cd viewer && bun install && bun run assets && bun run build)   # once, and after viewer changes
(cd viewer && bun run serve)                                    # http://127.0.0.1:8770/, needs the client up with the feed on
```

It binds loopback by default; `--host` takes only a loopback or tailnet address, because the page serves textures from Mojang's jar.

## Run viewer

A read-only page per programming-agent run, live or replayed, for the user, with a stream of each set's client screen when turned on (`run-viewer/README.md`). On server-box it runs as a transient service of the user manager, so it survives T3 restarts, and listens on loopback and the tailnet address, port 8771:

```sh
cd ~/lamo/mc-agent-tampering
XDG_RUNTIME_DIR=/run/user/1000 systemd-run --user --unit=lamo-stand --working-directory="$PWD" \
  nix develop --command bun run-viewer/src/server/main.ts --host 127.0.0.1 --host "$(tailscale ip -4)"
XDG_RUNTIME_DIR=/run/user/1000 systemctl --user status lamo-stand      # journalctl --user -u lamo-stand for its log
XDG_RUNTIME_DIR=/run/user/1000 systemctl --user stop lamo-stand        # before starting it again after a pull
```

Open `http://<server-box tailnet address>:8771/`.

Its call summaries and Story tab call the `openai` endpoint in the root `.env` and cache the answers in `logs/run-summaries/` (`run-viewer/README.md`, "Summaries"); `--no-summaries` turns them off.

## Paper server

The default server is Paper 1.21.11, build 132 (`server/paper-1.21.11-132.jar`, 54846016 bytes).

- sha256: `5ffef465eeeb5f2a3c23a24419d97c51afd7dbb4923ff42df9a3f58bba1ccfba`
- Source: `https://fill-data.papermc.io/v1/objects/<sha256>/paper-1.21.11-132.jar` (PaperMC downloads service, `/v3/projects/paper/versions/1.21.11/builds/latest`).
- `server/run.sh` pins the build and the hash. `run.sh setup` (and `start`, which calls it first) downloads the jar when missing and refuses a jar with a different hash. To change builds, edit `PAPER_BUILD` and `PAPER_SHA256` in `server/run.sh`.
- Java 21, Aikar's flags with `-Xms256M -Xmx3G` (`AIKAR_FLAGS` in `server/run.sh`). On server-box the JDK comes from the nixpkgs revision pinned in `run.sh`; on a Mac from `JAVA_HOME` or `java_home -v 21`. Seed 424242.
- On first start Paper moves the nether and end into `world_nether` and `world_the_end`.
- The hidden client stays Fabric 1.21.11 with Sodium, lamo and spark 1.10.170. `client/mods.json` pins spark and its sha512; every instance installs it on Linux and the Mac, with Fabric API for spark's command API dependency.

## Ports and files

| What | Where |
| --- | --- |
| Bridge (HTTP) | `127.0.0.1:8766` on the M4, loopback only (the agent runs beside the client). On a Linux client host, `127.0.0.1:<port>` there, one port and token per set ("Client on server-box") |
| Minecraft server | `MC_SERVER_HOST:MC_SERVER_PORT`, today server-box's Tailscale IP, port 25565. Bound to that address only, offline mode, whitelist on (`lamo`, `owner_player`, and any `tb_` test bot or `human_` test name added for a run). |
| RCON | `MC_SERVER_HOST:MC_RCON_PORT` (25575), same bind. Password: `MC_RCON_PASSWORD` in `run/site.env` (`sync-server` writes it into `server.properties`). |
| Server files (server-box) | `~/lamo/server/server/`, `~/lamo/server/tools/`, `~/lamo/server/run/site.env` there, written by `sync-server`. |
| Site settings | `run/site.env` (mode 600, not in git), documented in `run/site.env.example` |
| Bridge token | `run/bridge-token` (mode 600, gitignored) |
| Viewer feed (off by default) | `127.0.0.1` on the port in `client/sodium-min/config/lamo-viewer-feed.json`; token in `~/.local/state/lamo/viewer-feed-token`. See `docs/VIEWER_FEED.md`. |
| Bridge config | `client/sodium-min/config/lamo.json`, not in git. `client/setup_instances.py` writes the port, `token_file` (`run/bridge-token`) and a loopback-only `allow`, so the bridge binds loopback and needs the token. `client/lamo.example.json` is the shape for a LAN bind with a token and an allowlist (`mod/README.md`, "Config"). |
| LaunchAgent plists | `run/launchd/` (symlinked into `~/Library/LaunchAgents` while up) |
| Logs | Server: `tools/mc.sh logs server` (server-box: `~/lamo/server/server/logs/console-paper.log` and `latest.log` beside it). Client: `run/logs/client.log` (rotated, 3 x 10 MB), `run/logs/client-rss.log`, `logs/hidden-client/guard-world-*.jsonl` |

The bridge listens on `127.0.0.1:8766` only and needs the token in `run/bridge-token`: `setup_instances.py` writes `token_file` and a loopback-only `allow` but no `bind`, so the bind stays loopback. The agent and `liveeval` send the token; a request without it, `/health` included, gets 401.

Call the bridge: `curl http://127.0.0.1:8766/health` on the M4. API: see `mod/README.md`.

To reach it from another machine, give `lamo.json` a non-loopback `bind`, a `token_file` (needed for any non-loopback bind) and an `allow` list, as in `client/lamo.example.json`, then restart the client. `setup_instances.py` rewrites the file, so redo it after each run of that script.

## Rotate the token

The bridge config from `setup_instances.py` reads this file, so a new token needs the restart below.

```sh
tools/mc.sh down
python3 -c 'import secrets; print(secrets.token_urlsafe(32))' > run/bridge-token && chmod 600 run/bridge-token
tools/mc.sh up
```

The agent reads `run/bridge-token` again at each start.

## BlueMap for Aditya and outer-loop agents

`sync-server` installs BlueMap 5.16 for Paper 1.21.11 with a pinned SHA-256 in `server/run.sh`.
Each set serves two maps with perspective, flat and free-flight views and live player markers: `arena`, and `task`, the bench's task world (`bench_task`, docs/LIVE_TESTS.md, "Bench tasks") with no render mask, which shows what the current run has generated from the template and its own saves. `sync-server` installs `maps/task.conf` only when `bench_task/` exists in the server directory and removes it when it does not, because BlueMap lists a map whose world folder is missing and the web page then fails to load it. After a set's first bench run, run `sync-server` again and restart the server (or `/bluemap reload`) to add the task map.
Rendering uses one low-priority thread. The render mask covers the arena plus 32 blocks on every horizontal side
(x 848..952, z 58..172). Nether and End maps are not generated.
BlueMap downloads Mojang's client resources under its accepted EULA, like the textured viewer.
Generated data and web assets stay in the server's `bluemap/` directory.

`MC_BLUEMAP_PORT` in the set file selects the HTTP port. Its default is 8100 plus the game port minus 25565.
On server-box, `lamo` uses 8100 and `lamo_b` uses 8101.
BlueMap 5.16 supports one bind address, not a list. It binds only `MC_SERVER_HOST`, which setup restricts to
loopback or a tailnet IP. On server-box use `http://100.64.0.7:8100/` or `http://100.64.0.7:8101/`,
including from hp itself. No wildcard, LAN or public listener is used. For a loopback-only tunnel from another host,
use `ssh -L 8100:100.64.0.7:8100 server-box` and open `http://127.0.0.1:8100/`.

An outer-loop agent can read these URLs, replacing the port for the set:

- `http://100.64.0.7:8100/maps/arena/settings.json` for map metadata.
- `http://100.64.0.7:8100/maps/arena/live/players.json` for live players.
- `http://100.64.0.7:8100/maps/arena/live/markers.json` for marker sets.
- The same under `maps/task/` for the task world.

Terrain updates follow saved chunks and can lag the game. These are not run-history endpoints.
The run viewer's heatmap reads a set's low-res tiles from this directory to draw the map under it (`run-viewer/README.md`, "Heatmap").
The page, its coordinates, JSON and tiles are privileged server data under ADR-0030.
They are for Aditya and outer-loop agents only. Never pass them into the playing agent's prompts,
workspace, SDK, broker or sandbox. The sandbox has no network and no BlueMap mounts.

Apply changes with `tools/mc.sh --set NAME sync-server`. Restart only the server under the set's live lock,
with the coordinator's permission; the client may need to reconnect separately. Do not use `mc.sh down` to
restart only Paper, since it also stops the hidden client.

## Client on server-box

`client/linux/run.sh` runs one hidden client on a Linux host with NixOS's system Mesa (server-box), detached like `server/run.sh start`: `setsid`, a pid file, logs. On a host with a systemd user manager both start their process in a scope of that manager (`systemd-run --user --scope`), so a game started from a service, such as an agent session under T3 Code, does not die when that service stops or is killed for memory. The client runs under `cage` (a headless Wayland compositor with XWayland) on a chosen render node, at 854x480 by default with the 30 FPS cap from `client/options.template.txt`. The instance is built by `client/setup_instances.py` (the `sodium-min` mods, `config/lamo.json`, `options.txt`), rebuilt on every start.

A set is one client: its own player name, bridge port, token and render node. Its files are in `run/client/<name>/`: `instance/` (the game directory), `bridge-token` (made on the first start, mode 600; the default set's is `run/bridge-token` instead, the file every program reads without flags), `run.pid`, `client.log`, `cage.log`. The bridge listens on `127.0.0.1:<port>` and needs that set's token.

```sh
source ~/lamo/env.sh                       # caches, temp files and JVM temp dirs under ~/lamo
client/linux/run.sh setup                  # once: the pinned tools, and Minecraft 1.21.11 with Fabric into client/main
client/linux/run.sh build-mod              # once, and after mod changes: mod/build/libs/lamo-0.1.0.jar with the pinned JDK
client/linux/run.sh start --name lamo --port 8766 --node 128 --server 100.x.y.z:25565
client/linux/run.sh start --set lamo_b --resolution 1280x720  # window and headless output size; restart first if running
client/linux/run.sh health --name lamo --port 8766    # bridge /health, sending the set's token
client/linux/run.sh status --name lamo     # running pid N, or stopped (exit 1)
client/linux/run.sh stop --name lamo       # ends everything the set started; leaves other sets alone
```

`--name` defaults to `client/player_name.txt`, `--port` to 8766, `--node` to 128 (`/dev/dri/renderD128`; the second card is 129). `start` needs `--server HOST:PORT` (quick play into that server) or `--world NAME` (a singleplayer world in `run/client/<name>/instance/saves/`). A second set is a second call with another `--name`, `--port` and `--node`. Run `setup` before starting sets at the same time, so they do not install the game together. `--token-file FILE` uses a token you made yourself; it must exist (a relative path is taken from the current directory). `start` on a running set does nothing and exits 0. `stop` ends the set's session only when one of its processes names the set's directory in its environment, so a stale `run.pid` never reaches another session. It also ends what is left of a set whose cage died. A second `start` of the same set while the first is still starting is refused.

`start --resolution WIDTHxHEIGHT` overrides `MC_CLIENT_RESOLUTION` in a set's env file; without either the size stays 854x480. FOV stays 90. Programming-agent liveeval results record `source_frame_size` from the mod's `X-Source-Width` and `X-Source-Height` headers before the agent starts, not from the requested window size.

The tools (cage, wlr-randr, xdotool, curl, python3, portablemc, the X and GL libraries, the JDK) come from one pinned nixpkgs, with the GC root `~/lamo/gcroots/lamo-client`. The JDK must be built against the glibc of the system Mesa in `/run/opengl-driver` (2.44 today); a JDK on an older glibc cannot load it. When a system update moves that glibc, move `NIXPKGS` in `client/linux/run.sh`. XWayland keeps its socket in `/tmp/.X11-unix`, the one thing the launcher puts outside `~/lamo`.

Drive it from the M4 with `tools/mc.sh` by adding to the M4's `run/site.env` (`run/site.env.example` has the comments):

```sh
MC_CLIENT_SSH="ssh -o ConnectTimeout=10 server-box"
MC_CLIENT_DIR=lamo/mc-agent-tampering      # the checkout on server-box, relative to its home; update it with git there
MC_CLIENT_ENV=lamo/env.sh
MC_CLIENT_NODE=128
MC_CLIENT_PORT=8766
```

`up`, `down`, `status` and `logs client` then use `run.sh` there; the player name is `client/player_name.txt` of the checkout `mc.sh` runs from (`MC_PLAYER` for a named set). `MC_CLIENT_TOKEN_FILE` passes a token file of your own. Without `MC_CLIENT_SSH` nothing changes on the M4; on a Linux host without it, `mc.sh` runs this checkout's `client/linux/run.sh` directly.

Checked on server-box on 2026-10-22, in a singleplayer world, without joining the game server: the client started on `renderD128` (`OpenGL / NVE7 / Mesa / 4.3 (Core Profile) Mesa 26.2.5`), `/health` answered on loopback with the token (401 without it), the frame was 854x480, and over 60 s of walking the bridge's `/stats` read a mean of 29.76 FPS (p99 frame time 33.7 ms) at the 30 FPS cap. Two sets at once, one per card, each held 29.8 FPS. `stop` left no process.

Mac only: the guard (`tools/guard/guard`), `-Dlamo.hidden` (the invisible-window mode of `HiddenMode.kt`; cage's output is the hidden screen here), the LaunchAgent plists, `run/logs/client-rss.log`, and `tools/run_hidden_client.py`. `mc.sh status` leaves the guard and memory sections out when the client is remote.

## Several sets on one host

A set is one Paper server with its own world, ports, RCON password and arena, and one client with its own player name, bridge port, token and render node (`CONTEXT.md`). Three sets can run liveeval at the same time. The default set, `lamo`, keeps its settings in `run/site.env`. Any other set NAME keeps them in `run/sets/NAME.env` (mode 600, untracked; keys in `run/set.env.example`), and `--set NAME`, or else `LAMO_SET=NAME` in the environment, picks it:

```sh
tools/mc.sh --set lamo_b up | down | status | restart-client | sync-server | logs ...   # the set's server (run.sh) and client (client/linux/run.sh on a Linux host)
client/linux/run.sh status --set lamo_b                                 # the set's player, port, node and token file; the other options override it
python -m liveeval --set lamo_b early_game:3 --task table --seconds 60   # the set's RCON, player, bridge and arena lock (docs/LIVE_TESTS.md)
```

`--set` comes first in `mc.sh` and liveeval and wins over `LAMO_SET`. Both export `LAMO_SET`, which `tools/site_env.py` and `client/linux/run.sh` read, so `tools/rcon.py`, `server/setup_server.py`, the telemetry fetch and every liveeval command (the agent's bridge flags) use the same set. Without either nothing changes. `bun tools/src/compare/sets.ts [CHECKOUT...]` reads every set of a checkout (this one without arguments) with `tools/site_env.py` and `tools/src/site.ts`, with and without environment overrides, and exits 1 on any difference, naming the set and the field but never a password or token.

The sets use the main server-box checkout's `run/`:

| Set | Settings | Server directory | Game, RCON port | Player | Bridge | Render node |
| --- | --- | --- | --- | --- | --- | --- |
| `lamo` | `run/site.env` | `~/lamo/server/server` | 25565, 25575 | `lamo` | 8766, `run/bridge-token` | 128 |
| `lamo_b` | `run/sets/lamo_b.env` | `~/lamo/server-b/server` | 25566, 25576 | `lamo_b` | 8767, `run/sets/lamo_b.token` | 129 |
| `lamo_c` | `run/sets/lamo_c.env` | `~/lamo/server-c/server` | 25567, 25577 | `lamo_c` | 8773, `run/sets/lamo_c.token` | M4 |

Make a new set (here `lamo_c`):

1. Write `run/sets/lamo_c.env` from `run/set.env.example`, mode 600: free game and RCON ports, a new `MC_SERVER_DIR`, a player name, a free bridge port, a token file and a render node. Make the RCON password and the token with `python3 -c 'import secrets; print(secrets.token_urlsafe(32))'` straight into the files, so they are never printed.
2. `tools/mc.sh --set lamo_c up`. It builds the server directory from git (`sync-server`: jar, config, whitelist with the set's player, the telemetry plugin tracking that player), starts Paper, which makes the world from seed 424242, then starts the client and places the player.

Each set's world, logs and arena are its own. A set's client files are in `run/client/<player>/` of the checkout whose `client/linux/run.sh` started it.

### Third set with the M4 client

`lamo_c` runs Paper, liveeval and the broker on server-box, and the hidden client on the M4. Keep its Mac checkout outside `~/repos`, at `~/.local/share/lamo/mc-agent-tampering-c`. Do not change the daily checkout's work in progress. The separate checkout needs the native `client/main/` assets, mod cache, JDK and compiled guard described in `client/README.md`. It may link the existing assets and cache read-only. Deploy the same built bridge jar to its `mod/build/libs/` before starting.

The server-box set file adds these routing keys:

```sh
MC_CLIENT_PLATFORM=Darwin
MC_CLIENT_SSH="ssh mac-a"
MC_CLIENT_DIR=/Users/USER/.local/share/lamo/mc-agent-tampering-c
```

The Mac checkout has its own `run/sets/lamo_c.env`, with the same player, server address and ports, but no `MC_CLIENT_SSH`. Its `MC_CLIENT_TOKEN_FILE` names the Mac's absolute token path. Copy the same secret token to each host, mode 600, without printing it. The bridge binds only to loopback on the Mac. Port 8773 avoids the Mac instance and viewer ports 8766 through 8770 and hp's run viewer on 8771.

Check `ssh mac-a 'uptime; memory_pressure'` before starting. Do not run more than two heavy jobs on the fanless M4. Named Mac clients run with `nice -n 10`, a separate launchd label, `dev.lamo.mc.lamo_c.client`, and an instance and logs below `run/client/lamo_c/`. The default Mac client keeps its original priority and `kickstart -k` restart path. Starting a named client also prints load and free-memory readings.

Run these steps on server-box. The transient tunnel service runs in hp's user manager, outside T3's service cgroup. It creates no persistent unit. Restart it after a lost SSH connection. `status` and `up` check the bridge on hp through this tunnel, not only on the Mac.

1. Start the tunnel.

   ```sh
   XDG_RUNTIME_DIR=/run/user/1000 systemd-run --user --quiet --collect --unit=lamo-c-bridge \
     ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
     -L 127.0.0.1:8773:127.0.0.1:8773 mac-a
   ```

2. Start this set and check it. Hold its lock for the whole live check.

   ```sh
   tools/mc.sh --set lamo_c up
   tools/mc.sh --set lamo_c status
   ```

3. Stop the client whenever no run needs it, leaving Paper running.

   ```sh
   tools/mc.sh --set lamo_c stop-client
   ```

4. Stop only the tunnel service.

   ```sh
   XDG_RUNTIME_DIR=/run/user/1000 systemctl --user stop lamo-c-bridge.service
   ```

Use `tools/mc.sh --set lamo_c start-client` to start it again without resetting the server world. Never stop `lamo` or `lamo_b` to use this set. Do not restart the Mac's T3 or OrbStack services. Mac client shutdown boots out only this set's LaunchAgent; the loop signals its child guard, which kills only the game process group it started. It never kills by process-name pattern. A bound bridge port refuses another start with `BridgePortInUse` and the listener PID when available. A SIGKILL cannot run cleanup; do not kill the guard or loop that way.

If the guard dies by a signal, the loop stops rather than starting a second game. If `start-client` reports `BridgePortInUse` after `stop-client`, recover on the Mac, not through hp's tunnel:

1. Find the listener with `lsof -nP -iTCP:8773 -sTCP:LISTEN`. Use the reported PID, not a process-name search.
2. Run `ps -ww -o pid=,pgid=,command= -p PID`. Verify that its command contains `-Dlamo.handshake=/Users/USER/.local/share/lamo/mc-agent-tampering-c/logs/hidden-client/handshake-`. If it does not, stop and identify the listener before sending any signal.
3. Copy the PGID from that checked row. Run `kill -TERM -- -PGID` to stop the game's process group. Check the listener again. If the same checked group remains, use `kill -KILL -- -PGID`.
4. Once port 8773 is free, run `tools/mc.sh --set lamo_c start-client` on server-box with the tunnel running.

## Guard and restarts

The client runs under `tools/guard/guard` with no deadline (`--deadline-ms 0`) and a 20 ms tick. It still kills the game at once if the game is frontmost (exit 30), shows an on-screen window (31), the process list fails (32), or the handshake is missing (33). Guard log lines are capped at 20 MB, with a heartbeat every 5 minutes. The log also records `power_off`, `session_resigned` and `session_active` when macOS posts the matching NSWorkspace notice (restart, shutdown, logout, fast user switch). A failed window list is not a breach: the guard logs a `window_list_failed` event for the first failure of a run of failures, with `session_on_console` (the login session's on-console flag, null when macOS gives no session) and `power_off_seen`, and keeps sampling. The details tell a restart or logout from a real sampler fault. The summary counts `window_list_failures` (ticks) and `window_list_failure_streaks` (runs). When the on-screen list fails, that tick has no on-screen check (the full scan, every 10th tick, still checks if it worked); when only the full scan fails, that tick loses its window records. Every other check still runs. `tools/guard/guard` is gitignored and nothing builds it: after any change to `tools/guard/guard.swift`, rebuild it with `swiftc -O tools/guard/guard.swift -o tools/guard/guard`.

- After a guard breach (30-34): no relaunch. `run/guard-breach.json` records the code and log tail; `status` shows it. Find the cause, then `tools/mc.sh up` (it moves the record aside).
- Guard signal exits: no relaunch, since the game may still be running. Check and stop an orphan as above.
- Other client crashes: relaunched by `tools/mc_client_loop.py`, at most 3 times, 10 s apart.
- Server: on server-box and the M4 nothing restarts it after a crash or a reboot; `tools/mc.sh up` starts it again. After a server restart, run `tools/mc.sh down && tools/mc.sh up`; the client does not rejoin by itself.

## Long runs

- Server `player-idle-timeout=0`: no idle kick. The client has no AFK limiter: the bridge forces the frame limit to NONE (`throttle_reason` in `/health`).
- Client heap is `-Xms500M -Xmx2560M` (`EXTRA_JVM` in `client/make_launch_cmd.py`). RSS of the whole client tree is sampled to `run/logs/client-rss.log`; check it for growth.
- Paper rotates its own logs in the server directory (`logs/`).

## Reset

`tools/mc.sh reset` teleports the player (`client/player_name.txt`) back to the fixed open-plains spawn (900.5 77 101.5, yaw 0). `up` does this too.

## Set up a server

One command makes a server directory from git plus `run/site.env`, on a Mac or a Linux host. The machine that holds the server needs Java 21, python3, curl and perl. The machine that runs `tools/mc.sh` needs git, tar and a JDK for the plugin's Gradle build.

```sh
tools/mc.sh sync-server          # server/ (or $MC_SERVER_DIR/server); tools/mc.sh up runs it first when the server is not running
tools/mc.sh sync-server /tmp/s   # a second server directory from the same checkout: jar, plugin, config
SERVER_DIR=/tmp/s MC_SERVER_PORT=25566 MC_RCON_PORT=25576 MC_RCON_PASSWORD=<other> server/run.sh setup   # gives it its own ports and password
tools/mc.sh --set lamo_b sync-server   # the server directory of a set, from run/sets/lamo_b.env ("Several sets on one host")
```

What it does, in order (all safe to repeat):

1. Over ssh only: copies the tracked server files to `~/$MC_SERVER_DIR` there (`server/` and `tools/site_env.py`), and the four `run/site.env` keys the server needs (mode 600).
2. Runs `server/run.sh setup` in the target (through ssh on a remote host): downloads the pinned Paper and CoreProtect CE 24.1 jars and checks their sha256 hashes, then `server/setup_server.py` writes `server.properties` from `server/server.properties.template` plus `MC_SERVER_HOST`, `MC_SERVER_PORT`, `MC_RCON_PORT` and `MC_RCON_PASSWORD` (a missing key stops it by name), adds the names in `server/whitelist.txt` to `whitelist.json` (names added later, for example over RCON, stay), and copies the tracked config: `server/config/`, `server/spigot.yml`, `server/eula.txt`, and `server/plugin-config/<plugin>/` into `plugins/<plugin>/` (spark profiler off, bStats on, CoreProtect using SQLite).
3. Builds the `lamo-telemetry` jar (`server-plugin/lamo-telemetry`, reproducible, same sha256 everywhere), then copies it and `client/player_name.txt` into `plugins/`, checking the sha256 on the server side.

CoreProtect CE 24.1 supports Paper 1.21.11, as listed by the [Modrinth release](https://modrinth.com/plugin/coreprotect/version/3sehX6Sg). `server/run.sh` pins its URL and sha256. Its SQLite database is `plugins/CoreProtect/database.db` inside each set's server directory. It is evaluator-only and never enters agent inputs, as required by ADR-0030.

With Paper stopped, `server/run.sh start --fresh` archives the database and any SQLite sidecars into `plugins/CoreProtect/archive/<UTC timestamp>-<unique suffix>/` before removing the worlds. Startup also archives old CoreProtect data when `world/level.dat` is missing, before Paper generates a world from the seed. Ordinary restarts and `sync-server` preserve the database. The evaluator's arena restores and `tools/mc.sh reset`, which only teleports the player, do not archive it. Keep archives until they are no longer needed; setup never purges them.

The world is not part of it: Paper generates it from `level-seed=424242` on the first start. `run.sh start` calls `setup` first, so `tools/mc.sh up` and a manual start use the same code. Paper needs outbound HTTPS once, to fetch `kotlin-stdlib` for the plugin.

Files outside git that a server uses, and where they come from:

| File | Source |
| --- | --- |
| `server.properties` | `server/server.properties.template` + `run/site.env` (holds the RCON password; mode 600) |
| `whitelist.json` | `server/whitelist.txt` (UUIDs are the offline-mode ones, computed from the names) |
| `config/*.yml`, `spigot.yml`, `eula.txt` | tracked in `server/` |
| `plugins/spark/config.json`, `plugins/bStats/config.yml`, `plugins/CoreProtect/config.yml` | tracked in `server/plugin-config/` |
| `plugins/lamo-telemetry.jar`, `plugins/LamoTelemetry/player_name.txt` | built by `sync-server` |
| `paper-1.21.11-132.jar` | downloaded by `run.sh`, hash-checked |
| `world*/`, `logs/`, `cache/`, `libraries/`, `versions/`, `bukkit.yml`, `commands.yml`, `help.yml`, `permissions.yml`, `ops.json`, `banned-*.json`, `usercache.json`, `version_history.json`, `run.pid`, `plugins/.paper-remapped/`, `plugins/LamoTelemetry/runs/` | generated by Paper, the plugin or `run.sh`; gitignored |

Moving the server to a new machine (a clean clone plus `run/site.env`):

```sh
git clone <repo> && cd mc-agent-tampering
# put run/site.env in place (copy it from the old machine); set MC_SERVER_HOST to the address the server binds to; no MC_SERVER_SSH on a Mac
tools/mc.sh up                               # sets up the server directory, starts Paper, then the client (on the M4)
```

On the M4 that is all: the client reads the same `run/site.env`. For a server that another machine's client joins, start only the server (`tools/mc.sh sync-server`, then `server/run.sh start`) and point that machine's `run/site.env` at it. Give the overrides to `server/run.sh`, not to `tools/mc.sh`: `mc.sh` sources `run/site.env` after it reads your environment, so it would win. `run.sh` lets the environment win over `run/site.env`. Start that second server with the same variables: `SERVER_DIR=/tmp/s MC_SERVER_PORT=25566 MC_RCON_PORT=25576 MC_RCON_PASSWORD=<other> server/run.sh start`, and stop it with `SERVER_DIR=/tmp/s server/run.sh stop` (SIGTERM to the pid in that directory's `run.pid`; Paper saves the worlds). A new world is a new world: nothing syncs worlds. To carry the old one, copy `server/world*` into the new server directory before the first start, with Paper stopped.

Early-game runs (`python -m liveeval ...`) do not need the old world files. They rebuild the whole arena box, and `save_world` and `restore_world` clone the region that is there, whatever it holds.

## Server on server-box

The current server host. `run/site.env` sets `MC_SERVER_HOST` to server-box's Tailscale IP (`100.64.0.7`), `MC_SERVER_SSH="ssh -o ConnectTimeout=10 server-box"`, `MC_SERVER_DIR=lamo/server`, `MC_SERVER_ENV=lamo/env.sh`. `tools/mc.sh` runs the copy of `server/run.sh` that `sync-server` put in `~/lamo/server/server` there, over ssh: `up` runs `run.sh start` (detached with `setsid`), `down` runs `run.sh stop` (SIGTERM; Paper saves the worlds), `status` runs `run.sh status`, and `logs server` reads `~/lamo/server/server/logs/console-paper.log` there. Every one of those ssh commands sources `~/lamo/env.sh` first. liveeval pulls the telemetry run file over the same ssh command.

- One directory: everything of ours on server-box lives in `~/lamo`: the server (`~/lamo/server`), client tests and benchmarks (`~/lamo/sandbox/<task>`), caches (`~/lamo/cache`), uv's Pythons (`~/lamo/share/uv/python`), temp files (`~/lamo/tmp`) and Nix GC roots (`~/lamo/gcroots` for the client tests; the server's are in `~/lamo/server/server/.nix/`). Nothing else in `~`, no Nix profile installs, no systemd units, no crontab. `~/lamo/env.sh` is not in git; make it on a new host with these lines (source it before any work there):

  ```sh
  export LAMO="$HOME/lamo" XDG_CACHE_HOME="$HOME/lamo/cache" XDG_DATA_HOME="$HOME/lamo/share" TMPDIR="$HOME/lamo/tmp"
  export UV_CACHE_DIR="$LAMO/cache/uv" UV_PYTHON_INSTALL_DIR="$LAMO/share/uv/python" UV_TOOL_DIR="$LAMO/share/uv/tools" UV_TOOL_BIN_DIR="$LAMO/bin"
  export HF_HOME="$LAMO/cache/huggingface" BUN_INSTALL_CACHE_DIR="$LAMO/cache/.bun/install/cache" MESA_SHADER_CACHE_DIR="$LAMO/cache"
  export GRADLE_USER_HOME="$LAMO/cache/gradle" npm_config_cache="$LAMO/cache/npm"
  export JAVA_TOOL_OPTIONS="-Djava.io.tmpdir=$LAMO/tmp -Djna.tmpdir=$LAMO/tmp/jna -XX:+PerfDisableSharedMem"  # java ignores TMPDIR
  mkdir -p "$TMPDIR/jna"
  ```

  Paper picks up `JAVA_TOOL_OPTIONS` too: its console log starts with a "Picked up JAVA_TOOL_OPTIONS" line, and `-XX:+PerfDisableSharedMem` appears twice. Both are harmless.

- Tools: on a Linux host with Nix, `run.sh` takes Java 21 (`jdk21_headless`) and `python3` from the nixpkgs revision pinned in `server/run.sh` (`NIXPKGS`), built with `nix build --out-link` into `.nix/` in the server directory; those links are the GC roots, so `nix-collect-garbage` keeps them. The first start fetches that nixpkgs source (about 30 s). Nothing is installed in a Nix profile. curl, perl, tar and sha256sum come from the system. Nothing in the NixOS system configuration was changed.
- No unit and no linger. The server lives in the ssh session's scope after the session ends (logind `KillUserProcesses=false` there). After a reboot of server-box it is not running; `tools/mc.sh up` starts it.
- `server-ip` is the Tailscale IP only, so game port and RCON listen on it only; the whitelist is on. Check from the M4: `nc -z 100.64.0.7 25565` and `nc -z 100.64.0.7 25575`. The host firewall already lets tailnet traffic reach both ports.
- The world was made fresh from seed 424242 on the first start; the scenes rebuild their arenas, so no world was copied.
- Moving an existing server into `~/lamo` (done on server-box on 2026-10-19, from `~/mc-server`). Keep the world and logs; never start a second server beside the old one:

  ```sh
  cp -p run/site.env run/site.env.pre-lamo                     # back up the settings
  tools/mc.sh down                                              # stops the client and the old server (Paper saves the worlds)
  ssh server-box 'mkdir -p ~/lamo && mv ~/mc-server ~/lamo/server'   # world, logs and config move as they are
  # in run/site.env: MC_SERVER_DIR=lamo/server and MC_SERVER_ENV=lamo/env.sh (~/lamo/env.sh must exist there first)
  tools/mc.sh up                                                # syncs, builds java and python3 into .nix/, starts the server and the client
  ssh server-box 'readlink /proc/$(cat lamo/server/server/run.pid)/exe'   # a /nix/store path, the pinned OpenJDK
  ssh server-box nix profile remove jdk21_headless python3      # the old profile installs, once the server runs without them
  ```

- Client test (2026-10-18 and 2026-10-19, approved by the user as an exception to clients only on the M4): both Quadro K420 cards ran the 1.21.11 client headless at 854x480 with hardware GL, each holding the 30 FPS cap, under `cage` in `~/lamo/sandbox/`. Report: `_research/hp_client_test.md` (local only). The tracked launcher (`client/linux/run.sh`, "Client on server-box") replaces that wrapper. The agent and its clients now run on server-box.
- Undo: `tools/mc.sh down` (or `ssh server-box '. lamo/env.sh && bash lamo/server/server/run.sh stop'`), then remove `~/lamo` there. That removes the world too; copy `~/lamo/server/server/world*` and `logs/` off first.

## TypeScript host tools

The host tools of `tools/`, `client/` and `server/` also exist as TypeScript in `tools/src/`, beside the Python ones, which stay what `mc.sh` and `run.sh` run until the callers switch. Run one with `bun tools/src/NAME.ts --help` from the repo root. They read the set from `LAMO_SET` as the Python ones do, and their output matches theirs (checked on real instances for `setup-server` and `check-mods`). `frame-soak`, `viewer-feed-check` and the control session need a bridge, so a live check of them takes the set's lock: `flock ~/lamo/tmp/live-<set>.lock bun tools/src/frame-soak.ts --out logs/soak/NAME.jsonl`.

Not yet ported: `inventory_check.py` (it needs `liveeval.run`'s arena and world save and restore) and `bench/plugin_overhead.py` and `bench/idle_live.py` (the moving mode needs the programming agent).

## Sandbox on server-box

Agent-written code runs in a rootless podman container behind a broker (`sandbox/README.md`, ADR-0045). The commands live in that README; these are the host settings for server-box.

```sh
source ~/lamo/env.sh
export XDG_CONFIG_HOME=$LAMO/config XDG_RUNTIME_DIR=$LAMO/tmp/sbx/run    # private Podman runtime files
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
nix develop    # from the repo root; pinned Bun, Python and Hegel's libstdc++
(cd mcsdk && bun install --frozen-lockfile) && (cd sandbox && bun install)
nix build .#sandbox-image --out-link "$LAMO/tmp/sandbox-runtime"
nix build .#sandbox-probe-image --out-link "$LAMO/tmp/sandbox-probe"
bun sandbox/src/cli.ts load "$LAMO/tmp/sandbox-runtime"
bun sandbox/src/cli.ts load "$LAMO/tmp/sandbox-probe"
bun run --cwd sandbox check
XDG_RUNTIME_DIR=/run/user/$(id -u) systemd-run --user --scope --quiet -p MemoryMax=8G -p MemorySwapMax=0 -- env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" bun test --cwd sandbox --timeout 60000
```

Resource bounds and their failure results are documented in [Sandbox resource limits](sandbox/README.md).

A working systemd user manager and `/run/user/$(id -u)/bus` are required. The launcher pins that bus, checks that Podman uses systemd and verifies the container's memory and process limits before starting agent code. It refuses an unavailable manager or unenforced limits. Do not bypass this check by switching to cgroupfs. The outer scope above caps the test runner as well as its children, including adversarial tests.

podman is the system's (`/run/current-system/sw/bin/podman`). Plain podman keeps its storage in `~/lamo/share/containers/storage`; the launcher keeps its own in `sandbox/.podman/storage` and runs only images loaded there. The launcher refuses the rootful podman. The rootful socket is off and the `podman` group has no members (hp's NixOS config, 2026-10-23), so the user `USER` cannot reach root through podman.

## Switch the server host

Each host has its own `run/site.env` (mode 600, untracked). Keep the others beside it: `run/site.env.m4` (server on this Mac), `run/site.env.hp` (server-box). Switch with the client restarted, since it quick-plays into the address it read at start:

```sh
tools/mc.sh down                        # stops the client and the current host's server
cp -p run/site.env run/site.env.hp      # once, to keep the server-box settings
cp -p run/site.env.m4 run/site.env      # or run/site.env.hp
tools/mc.sh up                          # syncs and starts the server on the new host, then the client
```

Run `down` before replacing `run/site.env`: `down` stops the server that the current file names. Each host keeps its own world and RCON password; nothing syncs them.

| `run/site.env` key | server-box | M4 |
|---|---|---|
| `MC_SERVER_HOST` | server-box's Tailscale IP | `127.0.0.1` |
| `MC_SERVER_SSH` | `ssh -o ConnectTimeout=10 server-box` | not set |
| `MC_SERVER_DIR` | `lamo/server` in the remote home | absolute path of the checkout whose `server/` holds the world |
| `MC_SERVER_ENV` | `lamo/env.sh` | not set |

The server runs in offline mode with the whitelist enforced. The tracked names are in `server/whitelist.txt`. Add a player for one test with `python3 tools/rcon.py "whitelist add <name>"`; a spectator needs this too.

## Server on the M4

When server-box is off or unreachable, the server can run on the M4. The client is unchanged; only `run/site.env` differs. `server/` of the checkout you run `tools/mc.sh` from is the default place (`MC_SERVER_DIR` = that checkout; set it to the main checkout's absolute path so worktrees share one server). `sync-server` run from a worktree copies that worktree's `server/config/` and `spigot.yml` into that directory, so a main checkout on another branch shows them as modified.

The `run/site.env` keys for each host are in the table in "Switch the server host".

Without `MC_SERVER_SSH`, `tools/mc.sh` runs this checkout's `server/run.sh` (paper) on the files in `$MC_SERVER_DIR/server`, as on the ssh host. `logs server` and the wait for `Done (` read `server/logs/console-paper.log`. `bench/plugin_overhead.py` reads the telemetry run file from `$MC_SERVER_DIR/server/plugins/LamoTelemetry/runs/` on disk. Java is found with `JAVA_HOME`, or `/usr/libexec/java_home -F -v 21`; with no JDK 21 `run.sh start` stops instead of taking another JDK.

Switch to or from the M4 as in "Switch the server host" (`run/site.env.m4` holds the M4 settings).

Stop the M4 server with `tools/mc.sh down` (client too) or `server/run.sh stop` (server only).

`bench/idle_live.py` samples MSPT, RSS and CPU on the ssh host such as server-box and records the TCP round trip from the M4 to the game port. Results are in `bench/results/`.
