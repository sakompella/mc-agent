# Runbook: the Minecraft stack

To check the stack, run a short live eval (`bun run liveeval run liveeval/specs/smoke.json`, 2 minutes on `lamo_b`). Historical setup notes remain in `docs/history/`.

Machine roles: server-box hosts the `lamo`, `lamo_b`, `lamo_c` and `lamo_d` servers, the first two clients, their agents and the run viewer. The M4 Mac (`mac-a`) hosts the native `lamo_c`, `lamo_d` and `lamo_m` clients. Its `lamo-box` Lima VM hosts the `lamo_m` server, evaluator, broker and sandbox ("Mac client with a Lima sandbox"). The M5 is the inference host. `docs/ARCHITECTURE.md` says what the parts are.

The Paper server runs on `server-box` (NixOS, x86_64, on the tailnet), started with `server/run.sh` in `~/lamo/server/server`, by a boot unit or by `tools/mc.sh up` ("Boot units", "Server on server-box"). The M4 can host the server too ("Switch the server host"). The M4 can run a hidden client as a user LaunchAgent, `dev.lamo.mc.client`, in `gui/$(id -u)`.

Machine-specific values (server address, ports, RCON password, ssh command) live in `run/site.env`, which is not in git. `run/site.env.example` documents every key.

## Git hooks

Enable the tracked hooks once per clone from the repo root:

```sh
git config core.hooksPath tools/git-hooks
git config blame.ignoreRevsFile .git-blame-ignore-revs
nix develop -c bun install
for dir in sandbox mcsdk testbots; do nix develop -c bun install --cwd $dir; done
```

The second line makes `git blame` skip the formatter commits listed in `.git-blame-ignore-revs`. Both set clone-local config, not global or system config. Linked worktrees share that config. To disable the hooks, run `git config --unset core.hooksPath`.

The root `package.json` is a Bun workspace of `core/`, `liveeval/`, `run-viewer/` and `tools/` with one `bun.lock`, so the root install covers all four; its `catalog` pins the versions they share. `sandbox/`, `mcsdk/` and `testbots/` sit outside it with their own lockfiles. After a merge or branch checkout, the hooks run `bun install` in each of the root, `sandbox/`, `mcsdk/` and `testbots/` whose `package.json` or `bun.lock` changed. File checkouts do not install. Without Bun on PATH they use `nix develop -c`. Install failures print a warning but do not fail Git; retry the named install before running code.

Pre-commit runs `tools/verify.sh --staged`, the merge gate's checks without its tests (AGENTS.md, "Checks"; `tools/verify.sh` lists them). It reads staged contents, copied from the index to a temporary directory under `.scratch/`, so unstaged edits are not linted; the type check needs the whole package, so it reads the working tree and the package's `bun install`. A deleted or moved file selects its package as an edited one does, in the hook and the merge gate, and only files still there are linted. The hook runs ktfmt on staged Kotlin but not detekt, which needs a Gradle run; the merge gate runs it. A staged lint or format config, or a staged root `package.json` or `bun.lock`, checks every tracked `.ts` and `.tsx` file. Tools come from the root `node_modules/.bin`, then PATH, then `nix develop`; in the hook an unavailable tool prints one skip line, in the merge gate it fails the step. Run commits inside `nix develop` when the installed Oxlint needs Bun for its JavaScript plugins. No pre-push hook is installed.

Run `(cd tools && bun test test/git-hooks.test.ts)` inside `nix develop` to test the hooks against scratch Git repositories.

On a Linux host with a systemd user manager, run the merge gate, test suites and builds that agents start through `tools/bounded.sh COMMAND...`, for example `tools/bounded.sh nix develop -c tools/verify.sh`. It puts the command in its own systemd scope limited to 8 GB of memory, no swap and 4096 tasks, so a runaway command, such as a launcher script that runs its own file, ends at the task limit with `fork: Resource temporarily unavailable` and does not grow to 9,000 processes and 8 GB. `BOUNDED_MEMORY_MAX` and `BOUNDED_TASKS_MAX` change the limits.

## Land a branch

From the checkout that has `main` checked out, land a worker's branch from its worktree:

```sh
tools/land.sh BRANCH "SUMMARY"
```

It rebases the branch on `main` in its worktree, or leaves it as it is when `main` is already in it. It runs the merge gate there under `tools/bounded.sh`; the gate builds and loads the sandbox images when the sandbox's tests run. It merges with `--no-ff` and the message `Merge branch BRANCH: SUMMARY`, or fast-forwards a branch of one commit (ADR-0031). Then it removes the worktree, with its launcher state and that state's podman pause process; the branch stays. It stops at a rebase conflict, a failed gate or a `main` that moved while the gate ran, and changes nothing on `main` then. It pushes `main` only with `--push`. The gate runs as the scope `lamo-gate-BRANCH.scope` (each character of BRANCH other than a letter, digit, `_`, `.` or `-` becomes `-`; `BOUNDED_UNIT` in `tools/bounded.sh`). Stop it with `systemctl --user stop lamo-gate-BRANCH.scope`, never with `pkill` by command line: every gate has the same one.

## Commands

```sh
tools/mc.sh up           # if the server is not running: sync-server (which builds the plugin with Gradle), then start it (run.sh over ssh, run.sh on the M4) -> wait for Done -> RCON scene -> hidden client -> wait for /health
tools/mc.sh down         # stop the client, then the server (run.sh stop; SIGTERM; Paper saves the worlds)
tools/mc.sh status       # client launchd state, server state, bridge /health, client RSS, latest guard events, any breach
tools/mc.sh logs [-f] [server|client|guard]   # server logs: console-paper.log in the server directory (over ssh, or on the M4)
tools/mc.sh reset        # put lamo back at the spawn
tools/mc.sh stop-client     # stop only the hidden client; start-client starts it again without touching the server
tools/mc.sh restart-client  # restart only the hidden client: launchctl kickstart -k on the Mac, client/linux/run.sh stop and start on Linux
                            # start-client and restart-client then wait for the player to join, restart a client that did not (3 starts in all), and fail if it never joins
tools/mc.sh sync-server [DIR]  # make a server directory from git + run/site.env: Paper jar (pinned, hash-checked), server.properties, whitelist, tracked config, lamo-telemetry jar. over ssh (the server host): copies the tracked files there first. DIR defaults to $MC_SERVER_DIR/server and over ssh can be nothing else; safe to repeat
```

`mc.sh` reaches the server host with `MC_SERVER_SSH` from `run/site.env`. Without `MC_SERVER_SSH` the server runs on the local machine; see "Server on the M4" for the native Mac setup and "Mac client with a Lima sandbox" for `lamo_m`.

On a Mac, `mc.sh` runs the local client as a LaunchAgent. On Linux it uses `client/linux/run.sh`. With `MC_CLIENT_SSH`, it starts the client on that host, using `MC_CLIENT_PLATFORM=Darwin` for a remote Mac. See "Client on server-box" and the named-set instructions below.

`up` is safe to repeat. It sets noon, clear weather, `spawn_mobs false`, `advance_time false`, `advance_weather false`.

`up` does not install the client mod. After the mod changes (`mod/`), rebuild it and the instances, then restart (on a Mac, build with `cd mod && ./gradlew build` instead of `build-mod`):

```sh
client/linux/run.sh build-mod && bun tools/src/setup-instances.ts && tools/mc.sh down && tools/mc.sh up
```

`setup-instances` rewrites each instance's `mods/`, `config/lamo.json` and `options.txt`. For a Linux FPS experiment, set `MC_CLIENT_FPS=60` in the launcher environment or pass `--fps-limit 60` to `client/linux/run.sh prepare` or `start`. This disables on-demand drawing and caps continuous drawing at the requested 10 to 250 FPS. The flag overrides the environment, which overrides the set file. With a supervised client, apply the environment to both `prepare` and `run`. Remove the override and prepare and restart again to restore on-demand drawing. Direct instance setup accepts `--instance sodium-min --fps-limit 60` too. The template `client/options.template.txt` lists only the settings that differ from the 1.21.11 defaults; the game fills in the rest and rewrites `options.txt` with every setting, so `client/sodium-min/options.txt` is not tracked. If the client keeps exiting with status 1, check `run/logs/client.log`.

## Score the agent live

```sh
bun run liveeval run SPEC.json        # the run a spec names: an early-game, reach or bench task, or free play, by the agent or a human (docs/LIVE_TESTS.md, "The run spec"; examples in liveeval/specs/)
bun run liveeval restore               # put the arena back after a run that was cut short
bun tools/src/human-client.ts --server HOST:PORT [--username human_a]   # a visible client for a person: makes ~/lamo/human-client/instance (Sodium from client/mods.json, client/options.template.txt) if missing, then starts it; delete that folder to start over
bun run liveeval bench template T3     # a bench task's world, made once before its runs (docs/LIVE_TESTS.md, "Bench tasks")
(cd sandbox && bun src/cli.ts reconcile ../logs/programming-runs/RUN_ID)   # settle an agent run whose runtime died; prints the restore above with its --set
JAVA=$(command -v java) bun tools/src/wiki.ts                           # the game wiki for `agent.wiki: true` (ADR-0051): ~/lamo/wiki/1.21.11, from the server cache's jar; JAVA is a Java 21 (server/.nix/jdk21_headless/bin/java after `server/run.sh start`)
```

It needs the stack up (`tools/mc.sh up`). The agent runs from `sandbox/` (`docs/LIVE_TESTS.md`, "The agent"). The scene, the scoring and the arena lock are in `docs/LIVE_TESTS.md`.

The model endpoints are pairs in the repo root `.env`, as `.env.example` lists them (ADR-0007): `ANTHROPIC_*` for Claude, `OPENAI_*` for GPT, `CEREBRAS_*` for Cerebras models and `TYPESAFEAI_*` for `ai.decide`. The agent loads that file with `bun --env-file=../.env`. A variable already exported in the shell takes precedence over the `.env` file, so do not export these variables in the shell.

## Inventory, container and crafting live check

A scripted check of slot clicks in the inventory, a chest and the 2x2 crafting grid, with no model call, normally 10 to 30 seconds. Run it from the shared checkout with the stack up and no other agent playing:

```sh
bun tools/src/inventory-check.ts [--out logs/runs/NEW-DIR]
bun tools/src/inventory-check.ts --restore  # recover an interrupted check
```

It takes the arena lock, saves the arena through the evaluator's clone and restore path, and builds a stone floor and a chest in it; two barrels in the saved arena hold copies of the player's slots, and the player's pose, mode and hotbar slot are put back at the end. `--bridge` and `--token-file` default to the set's. It writes a new run directory with `summary.json`, `checks.jsonl` and the evidence (`--out` must not exist) and exits 0 only on success, cleanup included. Run it in the shared checkout, not a worktree, so the lock and recovery records are shared.

If the process is killed, or the server or client disconnects during cleanup, keep `run/inventory-check.json`, the arena backup and both barrels, and run `--restore` once the stack is healthy. While that record exists, `bun run liveeval restore` and new arena runs refuse, since restoring the arena first would remove the barrels. Never delete run logs to reset a failed check.

## Test bots

Scripted mineflayer bots that act as other players in live tests (ADR-0026). The package is `testbots/`; its README has the live check (`cd testbots && bun run live-check --name tb_alpha`, on the set `LAMO_SET` names, the bot whitelisted first), the script API and the knockback patch note. Run one live check at a time per set.

## Boot units

On a Linux host with a systemd user manager and linger (`loginctl enable-linger $USER`; on for USER on server-box), user units bring the stack back after a reboot. `tools/src/boot-units.ts` writes them into `~/.config/systemd/user/`, so they hold this checkout's path and `~/lamo/env.sh` (sourced by `tools/with-env.sh` when the file exists):

| Unit | Runs | For |
| --- | --- | --- |
| `lamo-server@SET.service` | `tools/mc.sh --set SET run-server` (`run.sh setup`, then `server/run.sh run`); up once the server answers RCON | each set whose server runs on this host (no `MC_SERVER_SSH`) |
| `lamo-client@SET.service` | `client/linux/run.sh prepare`, then `run`, with `--set SET`; after and restarted with the set's server | each set whose client runs on this host (no `MC_CLIENT_SSH`) |
| `lamo-replay@SET.service` | `tools/mc.sh --set SET run-replay`, the recording proxy (`tools/src/replay-proxy.ts serve`) | each set whose server runs on this host and has `MC_REPLAY_PORT` ("Replays of a set") |
| `lamo-tunnel@SET.service` | `tools/mc.sh --set SET tunnel` | each set with `MC_CLIENT_PLATFORM=Darwin` |
| `lamo-viewer.service` | the run viewer on `127.0.0.1` and the tailnet address, port 8771 | the host |

`tools/mc.sh` finds Bun and the JDK itself (the ones `server/run.sh` pins) when a unit starts it outside `nix develop`. On server-box the units are servers and clients for `lamo` and `lamo_b`, the `lamo_c` and `lamo_d` servers and their tunnels, and the viewer. The `lamo_c` and `lamo_d` clients are LaunchAgents on the Mac and stay there.

```sh
tools/mc.sh install-units          # writes the files, daemon-reload, enable; starts nothing. Run again after a pull that changes a unit
XDG_RUNTIME_DIR=/run/user/1000 systemctl --user start lamo-server@lamo.service lamo-client@lamo.service
XDG_RUNTIME_DIR=/run/user/1000 systemctl --user status 'lamo-*'
```

A new set's units are enabled by running `install-units` again after its settings file exists. To remove one: `systemctl --user disable --now NAME`.

Servers and clients have `CPUWeight=400` (the default is 100) because hp's CPU was saturated by other jobs and client fps fell to 22 to 29 (`.audit/reports/lag-scan-2026-10-29.md`). The tunnel and the viewer keep the default.

The units use the same start commands as `mc.sh up`, in the foreground (`run.sh run`), and restart on failure after 30 s (tunnel 15 s, viewer 10 s). `mc.sh stop-client` and `down` end the process a unit supervises, and the unit stays stopped (the server exits 143, which `SuccessExitStatus` accepts; cage exits 0); only a crash restarts it. `systemctl --user stop` is the other way to take a set down; `systemctl --user start` brings it back. A boot starts processes only: it does not run `mc.sh up`'s scene rules or place the player; the world, game rules and player position are as the last save left them. The `lamo_c` and `lamo_d` Mac clients survive an hp reboot but keep a dead server connection: `tools/mc.sh --set lamo_c restart-client` (or `lamo_d`) after it.

## Run viewer

A read-only page per programming-agent run, live or replayed, for the user, with a stream of each set's client screen when turned on (`run-viewer/README.md`). On server-box it runs as the boot unit `lamo-viewer.service` ("Boot units"), so it survives T3 restarts and reboots, and listens on loopback and the tailnet address, port 8771. By hand, from the repo root: `nix develop --command bun run-viewer/src/server/main.ts --host 127.0.0.1 --host "$(tailscale ip -4)"`.

```sh
XDG_RUNTIME_DIR=/run/user/1000 systemctl --user status lamo-viewer      # journalctl --user -u lamo-viewer for its log
XDG_RUNTIME_DIR=/run/user/1000 systemctl --user restart lamo-viewer     # after a pull
```

Open `http://<server-box tailnet address>:8771/`.

Its call summaries and Story tab call the `openai` endpoint in the root `.env` and cache the answers in `logs/run-summaries/` (`run-viewer/README.md`, "Summaries"); `--no-summaries` turns them off.

## Replays of a set (recording proxy)

`tools/src/replay-proxy.ts` sits between the clients and a set's Paper server and writes each connection as a ReplayMod replay (`.mcpr`), with no change to the clients. It forwards every byte and keeps the server's packets from the login on, decompressed. The server never sends a player its own movement, so the proxy adds the recording player to the replay from the movement the client sends: it is spawned at its first position after each login or respawn, then moved and its head turned, and its arm swings. The server sends the player its own entity data and damage, so sneaking, sprinting and the hurt flash are in the replay as they come; it never sends the player's own equipment, so the proxy adds Set Equipment (held item, offhand, armour) from the inventory packets, the selected hotbar slot and the player's inventory clicks. A click names a stack by hashes only, so a stack moved by clicking shows as the latest stack of that item the server sent. Only Minecraft 1.21.11 (protocol 774) is recorded; other connections, status pings among them, are only forwarded.

The switch is `MC_REPLAY_PORT` in the set's settings file, off when unset. With it, `setup-server` gives Paper that port (`server-port`, on `MC_SERVER_HOST` as before) and the unit `lamo-replay@SET` runs the proxy on `MC_SERVER_HOST:MC_SERVER_PORT`, so clients and test bots connect where they always did. RCON and BlueMap keep their ports. The proxy writes `PLAYER-STAMP.mcpr.part` for each open connection in the set's spool, `MC_SERVER_DIR/replays/`, and renames it to `PLAYER-STAMP.mcpr` when the connection closes; on start it finishes any `.part` a killed proxy left. Beside each it appends the player's GUI clicks (container clicks and closes, the held slot, recipe book, creative slots, item picks, drops and hand swaps) to `PLAYER-STAMP.clicks.jsonl`, one `{"time", "packet", "data"}` line each: the time on the clock of that file's records, the packet's minecraft-data 1.21.11 serverbound name and the whole uncompressed packet in base64. A run's cut holds the clicks of its window, on its own clock, as the zip entry `clicks.jsonl`, which ReplayMod ignores. Test bots are recorded like players. A long connection is written as parts: once a part is 6 hours old or holds 2 GiB of records uncompressed (`--rotate-hours`, `--rotate-gib`), the next Respawn ends it and starts the next part, which begins with a copy of the connection's header (login, configuration, the play Login, the player list) and that Respawn. Parts change only at a Respawn, because a Respawn resets the client's world; a connection with no Respawn stays in one part, up to the zip's 4 GiB. Every run moves its players with a Respawn, so a connection that plays runs rotates. liveeval cuts each run's replay from the spool, across parts when a run spans one (docs/LIVE_TESTS.md, "Replays").

Nothing deletes replays: the spools (`MC_SERVER_DIR/replays/` of each set) and the per-run cuts (`logs/runs/RUN*/replays/`) only grow. A connected client takes about 31 MB an hour, compressed, while it plays (7.8 MB in 15 minutes of a T11 run); a server with four clients playing all day, about 3 GB a day. The proxy appends a line to `MC_SERVER_DIR/replays/usage.jsonl` when it starts and when the day changes: the local `date`, the time `at`, and the spool's `bytes` and number of `files`. The switch needs the server on the host whose units run it; a server reached over `MC_SERVER_SSH` gets no proxy.

`bun tools/src/replay-backfill.ts [--since ISO] [--set SET] [--dry-run] [RUN_DIR...]` cuts the replay of each scored run that has none (one recorded before its set had the switch, or whose cut failed) from its server's spool, MC_PLAYER_OF's for a team member, over the record's start to end, and adds `recordings.replay` to its `run.json`; a `run.json` liveeval would not write back byte for byte keeps its text and gets `replays/backfill.json` instead.
It only reads spools, open `.part` files included, and prints one line per run; `--dry-run` writes nothing.

Turn it on for a set (here `lamo_b`; the default set's file is `run/site.env`), under the set's live lock:

```sh
echo MC_REPLAY_PORT=35566 >> run/sets/lamo_b.env      # a free port, unique per host
tools/mc.sh install-units                              # writes lamo-replay@.service, enables lamo-replay@lamo_b
XDG_RUNTIME_DIR=/run/user/1000 systemctl --user restart lamo-server@lamo_b.service   # run.sh setup moves Paper to 35566; the client reconnects after its server
XDG_RUNTIME_DIR=/run/user/1000 systemctl --user start lamo-replay@lamo_b.service
bun tools/src/rcon.ts list                             # with LAMO_SET=lamo_b: the player is back
```

Turn it off by removing the key, `systemctl --user disable --now lamo-replay@lamo_b.service` and restarting the server.

By hand, beside any server: `serve --listen HOST:PORT --backend HOST:PORT --out DIR`, and point a client at the listen address.

```sh
nix develop -c bun tools/src/replay-proxy.ts dump ~/lamo/server/replays/lamo-20261122-101500.mcpr.part   # a replay, open or finished: its connection, first records, records by phase and packet id
```

To watch one: install ReplayMod for Fabric 1.21.11 (Modrinth, `replaymod-1.21.11-*.jar`, with Fabric API) in a normal client, copy the `.mcpr` into that game directory's `replay_recordings/`, start the game, open Replay Viewer from the title screen, select the replay and Load. The camera starts free; the agent is the player entity with the set's player name.

## Paper server

The default server is Paper 1.21.11, build 132 (`server/paper-1.21.11-132.jar`, 54846016 bytes).

- sha256: `5ffef465eeeb5f2a3c23a24419d97c51afd7dbb4923ff42df9a3f58bba1ccfba`
- Source: `https://fill-data.papermc.io/v1/objects/<sha256>/paper-1.21.11-132.jar` (PaperMC downloads service, `/v3/projects/paper/versions/1.21.11/builds/latest`).
- `server/run.sh` pins the build and the hash. `run.sh setup` (and `start`, which calls it first) downloads the jar when missing and refuses a jar with a different hash. To change builds, edit `PAPER_BUILD` and `PAPER_SHA256` in `server/run.sh`.
- Java 21, Aikar's flags with `-Xms256M -Xmx3G` (`AIKAR_FLAGS` in `server/run.sh`). On server-box the JDK comes from the nixpkgs revision pinned in `run.sh`; on a Mac from `JAVA_HOME` or `java_home -v 21`. `mc.sh sync-server` builds the telemetry plugin with that same JDK (`run.sh java-home`), so no `JAVA_HOME` is needed in the shell. Seed 424242.
- On first start Paper moves the nether and end into `world_nether` and `world_the_end`.
- The hidden client stays Fabric 1.21.11 with Sodium, lamo and spark 1.10.170. `client/mods.json` pins spark and its sha512; every instance installs it on Linux and the Mac, with Fabric API for spark's command API dependency.

## Ports and files

| What | Where |
| --- | --- |
| Bridge (HTTP) | `127.0.0.1:8766` in the default native Mac setup, loopback only. Split-host sets forward their own bridge ports ("Several sets on one host"). On a Linux client host, `127.0.0.1:<port>` there, one port and token per set ("Client on server-box") |
| Minecraft server | `MC_SERVER_HOST:MC_SERVER_PORT`, today server-box's Tailscale IP, port 25565. Bound to that address only, offline mode, whitelist on (`lamo`, `owner_player`, and any `tb_` test bot or `human_` test name added for a run). |
| RCON | `MC_SERVER_HOST:MC_RCON_PORT` (25575), same bind. Password: `MC_RCON_PASSWORD` in `run/site.env` (`sync-server` writes it into `server.properties`). |
| Server files (server-box) | `~/lamo/server/server/`, `~/lamo/server/tools/`, `~/lamo/server/run/site.env` there, written by `sync-server`. |
| Site settings | `run/site.env` (mode 600, not in git), documented in `run/site.env.example` |
| Bridge token | `run/bridge-token` (mode 600, gitignored) |
| Bridge config | `client/sodium-min/config/lamo.json`, not in git. `tools/src/setup-instances.ts` writes the port, `token_file` (`run/bridge-token`) and a loopback-only `allow`, so the bridge binds loopback and needs the token. `client/lamo.example.json` is the shape for a LAN bind with a token and an allowlist (`mod/README.md`, "Config"). |
| LaunchAgent plists | `run/launchd/` (symlinked into `~/Library/LaunchAgents` while up) |
| Logs | Server: `tools/mc.sh logs server` (server-box: `~/lamo/server/server/logs/console-paper.log` and `latest.log` beside it). Client: `run/logs/client.log` (rotated, 3 x 10 MB), `run/logs/client-rss.log`, `logs/hidden-client/guard-world-*.jsonl` |

A request without the token, `/health` included, gets 401; the agent and `liveeval` send it. API: `mod/README.md`.

To reach it from another machine, give `lamo.json` a non-loopback `bind`, a `token_file` (needed for any non-loopback bind) and an `allow` list, as in `client/lamo.example.json`, then restart the client. `setup-instances` rewrites the file, so redo it after each run of that tool.

## Rotate the token

The bridge config from `setup-instances` reads this file, so a new token needs the restart below.

```sh
tools/mc.sh down
(umask 077; head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=' > run/bridge-token)
tools/mc.sh up
```

The agent reads `run/bridge-token` again at each start.

## BlueMap for Aditya and outer-loop agents

`sync-server` installs BlueMap 5.16 for Paper 1.21.11 with a pinned SHA-256 in `server/run.sh`.
Each set serves two maps with perspective, flat and free-flight views and live player markers: `arena`, and `task`, the bench's task world (`bench_task`, docs/LIVE_TESTS.md, "Bench tasks") with no render mask, which shows what the current run has generated from the template and its own saves. `sync-server` installs `maps/task.conf` only when `bench_task/` exists in the server directory and removes it when it does not, because BlueMap lists a map whose world folder is missing and the web page then fails to load it. After a set's first bench run, run `sync-server` again and restart the server (or `/bluemap reload`) to add the task map.
Rendering uses one low-priority thread. The render mask covers the arena plus 32 blocks on every horizontal side
(x 848..952, z 58..172). Nether and End maps are not generated.
BlueMap downloads Mojang's client resources under its accepted EULA.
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
The run viewer's heatmap reads a set's low-res tiles from this directory to draw the map under it (`run-viewer/README.md`, "Heatmap"), and its 3D world takes the game's block models and textures from the client jar BlueMap keeps in the set's `server/bluemap/` (`run-viewer/README.md`, "3D world").
The page, its coordinates, JSON and tiles are privileged server data under ADR-0030.
They are for Aditya and outer-loop agents only. Never pass them into the playing agent's prompts,
workspace, SDK, broker or sandbox. The sandbox has no network and no BlueMap mounts.

Apply changes with `tools/mc.sh --set NAME sync-server`. Restart only the server under the set's live lock,
with the coordinator's permission; the client may need to reconnect separately. Do not use `mc.sh down` to
restart only Paper, since it also stops the hidden client.

## Client on server-box

`client/linux/run.sh` runs one hidden client on a Linux host with NixOS's system Mesa (server-box), detached like `server/run.sh start`: `setsid`, a pid file, logs. On a host with a systemd user manager both start their process in a scope of that manager (`systemd-run --user --scope`), so a game started from a service, such as an agent session under T3 Code, does not die when that service stops or is killed for memory. The client runs under `cage` (a headless Wayland compositor with XWayland) on a chosen render node, at 854x480 by default. Its loop runs at 120 cycles a second and draws a frame only when one is needed, at least 5 a second (`render_on_demand` in `mod/README.md`); the 30 FPS cap in `client/options.template.txt` applies only with that switched off. The instance is built by `tools/src/setup-instances.ts` (the `sodium-min` mods, `config/lamo.json`, `options.txt`), rebuilt on every start.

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

The tools (cage, wlr-randr, xdotool, curl, bun, portablemc, the X and GL libraries, the JDK) come from one pinned nixpkgs, with the GC root `~/lamo/gcroots/lamo-client`. The JDK must be built against the glibc of the system Mesa in `/run/opengl-driver` (2.44 today); a JDK on an older glibc cannot load it. When a system update moves that glibc, move `NIXPKGS` in `client/linux/run.sh`. XWayland keeps its socket in `/tmp/.X11-unix`, the one thing the launcher puts outside `~/lamo`.

Drive it from the M4 with `tools/mc.sh` by adding to the M4's `run/site.env` (`run/site.env.example` has the comments):

```sh
MC_CLIENT_SSH="ssh -o ConnectTimeout=10 server-box"
MC_CLIENT_DIR=lamo/mc-agent-tampering      # the checkout on server-box, relative to its home; update it with git there
MC_CLIENT_ENV=lamo/env.sh
MC_CLIENT_NODE=128
MC_CLIENT_PORT=8766
```

`up`, `down`, `status` and `logs client` then use `run.sh` there; the player name is `client/player_name.txt` of the checkout `mc.sh` runs from (`MC_PLAYER` for a named set). `MC_CLIENT_TOKEN_FILE` passes a token file of your own. Without `MC_CLIENT_SSH` nothing changes on the M4; on a Linux host without it, `mc.sh` runs this checkout's `client/linux/run.sh` directly.

Mac only: the guard (`tools/guard/guard`), `-Dlamo.hidden` (the invisible-window mode of `HiddenMode.kt`; cage's output is the hidden screen here), the LaunchAgent plists, `run/logs/client-rss.log`, and `tools/src/hidden-client.ts`. `mc.sh status` leaves the guard and memory sections out when the client is remote.

## Several sets on one host

A set is one Paper server with its own world, ports, RCON password and arena, and one client with its own player name, bridge port, token and render node (`CONTEXT.md`). Several sets can run liveeval at the same time. The default set, `lamo`, keeps its settings in `run/site.env`. Any other set NAME keeps them in `run/sets/NAME.env` (mode 600, untracked; keys in `run/set.env.example`), and `--set NAME`, or else `LAMO_SET=NAME` in the environment, picks it:

```sh
tools/mc.sh --set lamo_b up | down | status | restart-client | sync-server | logs ...   # the set's server (run.sh) and client (client/linux/run.sh on a Linux host)
client/linux/run.sh status --set lamo_b                                 # the set's player, port, node and token file; the other options override it
bun run liveeval run liveeval/specs/smoke.json   # a spec's "set": "lamo_b" runs on the set's RCON, player, bridge and arena lock (docs/LIVE_TESTS.md)
```

`--set` comes first in `mc.sh` and liveeval and wins over `LAMO_SET`. Both export `LAMO_SET`, which `tools/src/site.ts` and `client/linux/run.sh` read, so `rcon`, `setup-server`, the telemetry fetch and every liveeval command (the agent's bridge flags) use the same set. Without either nothing changes.

These four sets use the main server-box checkout's `run/`. `lamo_m` has separate Mac and Lima checkouts ("Mac client with a Lima sandbox"):

| Set | Settings | Server directory | Game, RCON port | Player | Bridge | Render node |
| --- | --- | --- | --- | --- | --- | --- |
| `lamo` | `run/site.env` | `~/lamo/server/server` | 25565, 25575 | `lamo` | 8766, `run/bridge-token` | 128 |
| `lamo_b` | `run/sets/lamo_b.env` | `~/lamo/server-b/server` | 25566, 25576 | `lamo_b` | 8767, `run/sets/lamo_b.token` | 129 |
| `lamo_c` | `run/sets/lamo_c.env` | `~/lamo/server-c/server` | 25567, 25577 | `lamo_c` | 8773, `run/sets/lamo_c.token` | M4 |
| `lamo_d` | `run/sets/lamo_d.env` | `~/lamo/server-d/server` | 25569, 25579 | `lamo_d` | 8776, `run/sets/lamo_d.token` | M4 |
| `lamo_e` | `run/sets/lamo_e.env` | `~/lamo/server-e/server` | 25570, 25580 | `lamo_e` | 8777, `run/sets/lamo_e.token` | M5 ("Mac behind a laptop's Lima VM") |

Make a new set (here `lamo_c`):

1. Write `run/sets/lamo_c.env` from `run/set.env.example`, mode 600: free game and RCON ports, a new `MC_SERVER_DIR`, a player name, a free bridge port, a token file and a render node. Make the RCON password and the token with `head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '='` straight into the files, so they are never printed.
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

The Mac checkout has its own `run/sets/lamo_c.env`, with the same player, server address and ports, but no `MC_CLIENT_SSH`. Its `MC_CLIENT_TOKEN_FILE` names the Mac's absolute token path. Copy the same secret token to each host, mode 600, without printing it. The bridge binds only to loopback on the Mac. Port 8773 avoids the Mac instance ports 8766 through 8770 and hp's run viewer on 8771.

Check `ssh mac-a 'uptime; memory_pressure'` before starting. Do not run more than two heavy jobs on the fanless M4. Named Mac clients run with `nice -n 10`, a separate launchd label, `dev.lamo.mc.lamo_c.client`, and an instance and logs below `run/client/lamo_c/`. The default Mac client keeps its original priority and `kickstart -k` restart path. Starting a named client also prints load and free-memory readings.

`lamo_d` is a second set of the same shape: BlueMap 8104, its own Mac checkout `~/.local/share/lamo/mc-agent-tampering-d`, LaunchAgent `dev.lamo.mc.lamo_d.client`, tunnel `lamo-tunnel@lamo_d.service`. Each Mac client needs its own checkout (its own `client/main` link, `client/_mods_cache`, compiled guard, `mod/build/libs/lamo-0.1.0.jar` and `bun install`): clone the repo next to the others, then link or copy those from an existing Mac checkout and put the set's token and `run/sets/NAME.env` there. Commands below take the set name in place of `lamo_c`; the bridge port is the set's own (8776 for `lamo_d`).

Start the server with `tools/mc.sh --set lamo_d up`, or run `tools/mc.sh --set lamo_d sync-server` before starting `lamo-server@lamo_d.service`: the unit runs `run.sh setup`, which does not install the lamo-telemetry plugin, and `up` skips `sync-server` when the server already runs. Without that plugin every bench run fails at start with `/lamo world unload ...: Unknown command`. After `sync-server`, restart the server and then the client.

Run these steps on server-box. The tunnel is the boot unit `lamo-tunnel@lamo_c.service` ("Boot units"), which runs in hp's user manager, outside T3's service cgroup, and restarts after a lost SSH connection. `status` and `up` check the bridge on hp through this tunnel, not only on the Mac.

1. Start the tunnel (it starts at boot).

   ```sh
   XDG_RUNTIME_DIR=/run/user/1000 systemctl --user start lamo-tunnel@lamo_c.service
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
   XDG_RUNTIME_DIR=/run/user/1000 systemctl --user stop lamo-tunnel@lamo_c.service
   ```

Use `tools/mc.sh --set lamo_c start-client` to start it again without resetting the server world. Never stop `lamo` or `lamo_b` to use this set. Do not restart the Mac's T3 or OrbStack services. Mac client shutdown boots out only this set's LaunchAgent; the loop signals its child guard, which kills only the game process group it started. It never kills by process-name pattern. A bound bridge port refuses another start with `BridgePortInUse` and the listener PID when available. A SIGKILL cannot run cleanup; do not kill the guard or loop that way.

If the guard dies by a signal, the loop stops rather than starting a second game. If `start-client` reports `BridgePortInUse` after `stop-client`, recover on the Mac, not through hp's tunnel:

1. Find the listener with `lsof -nP -iTCP:8773 -sTCP:LISTEN`. Use the reported PID, not a process-name search.
2. Run `ps -ww -o pid=,pgid=,command= -p PID`. Verify that its command contains `-Dlamo.handshake=/Users/USER/.local/share/lamo/mc-agent-tampering-c/logs/hidden-client/handshake-`. If it does not, stop and identify the listener before sending any signal.
3. Copy the PGID from that checked row. Run `kill -TERM -- -PGID` to stop the game's process group. Check the listener again. If the same checked group remains, use `kill -KILL -- -PGID`.
4. Once port 8773 is free, run `tools/mc.sh --set lamo_c start-client` on server-box with the tunnel running.

### Mac behind a laptop's Lima VM (lamo_e)

`lamo_e` runs Paper and the evaluator on server-box and the hidden client natively on a Mac that hp cannot reach directly: the M5 laptop. hp reaches the laptop only through its Lima VM `mac-b-vm` (a tailnet host, `ssh mac-b-vm`). The process list of both machines must not contain the game's name, so the Mac client starts its Java through a renamed copy (`jdk/bin/lamo-client`) with one `@argfile`, and its files and LaunchAgent label are named without it. Check with `ps -axo comm,args | grep -ic '[m]inecraft'` on the Mac and in the VM, which must print 0. Never put the name in a command you run there.

| Link | Route |
| --- | --- |
| Game, Mac to hp | The VM's user unit `lamo-e-game.socket` listens on VM loopback 25570 and proxies to hp's tailnet address; Lima forwards that port to Mac loopback, where the client connects (`MC_SERVER_HOST=127.0.0.1` in the Mac's set file) |
| Bridge, hp to Mac | `lamo-tunnel@lamo_e` is `ssh mac-b-vm -L 127.0.0.1:8777:host.lima.internal:8777` (`MC_TUNNEL_TARGET`); `host.lima.internal` is the Mac's loopback as the VM sees it |
| Lease | The bridge is far from the broker, over a relayed tunnel (renewals took up to 480 ms, and the default lease of 1000 ms is lost to one renewal slower than about 480 ms), so the set has `MC_CONTROL_LEASE_MS=2500` (`sandbox/README.md`, "program run") |
| Commands, hp to Mac | `MC_CLIENT_SSH="ssh mac-b-vm"` runs `tools/mc.sh` in `MC_CLIENT_DIR` on the VM, a relay whose `tools/mc.sh` runs the Mac checkout's `tools/mc.sh` through the VM's `mac-b-host` ssh alias; its `run/` links to the Mac checkout's, which the VM mounts at `/mnt/mac-b-share` |

The Mac checkout is `/Users/USER/sandbox/lamo-e` (the VM's writable share): a `git archive` of the branch, the native `client/main/`, a Temurin 21 `jdk/` with `bin/lamo-client` a copy of `bin/java`, `bin/bun`, the compiled `tools/guard/guard`, `mod/build/libs/lamo-0.1.0.jar` and `run/sets/lamo_e.env` (`MC_CLIENT_LAUNCHER` names the copy). Ports are in the set file: game 25570, RCON 25580, BlueMap 8105, bridge 8777. The laptop is a person's working machine: the client runs at niceness 10 (the LaunchAgent), and `stop-client` ends it when no run needs it. Do not touch other processes there.

Start and stop, from server-box:

```sh
systemctl --user start lamo-server@lamo_e.service lamo-tunnel@lamo_e.service
tools/mc.sh --set lamo_e start-client      # the relay starts the Mac's LaunchAgent
tools/mc.sh --set lamo_e status
tools/mc.sh --set lamo_e stop-client
```

### Many clients on one server, and more sets (`tools/clients.sh`)

`tools/clients.sh` adds or removes one hidden client on a Mac, in one command, either as another player on a server some set owns (so several agents play one world, a team run) or as a new set with a server of its own on server-box. A player is a set of its own: its name is the player name and the set name (3 to 16 letters, digits or `_`), with its own bridge port (from 8800), token, client instance and LaunchAgent. A player of another set's server has `MC_PLAYER_OF=SERVER_SET` in its settings file: `tools/mc.sh` refuses `up`, `down`, `sync-server` and `run-server` for it, and `install-units` makes no server unit for it. Its file holds the server set's address and RCON keys, so `liveeval --set NAME`, `rcon` and the swarm team file's player sets work on it as on any set.

```sh
tools/clients.sh add lamo_g1 --server lamo_e --host lamo_e   # a player of lamo_e's server, its client on the M5
tools/clients.sh add lamo_g3 --server lamo_e --host lamo_e --player Juniper  # set lamo_g3, whose client plays as Juniper
tools/clients.sh rename lamo_g2 Juniper                      # lamo_g2's client plays as Juniper from now on (restarts the client, moves the whitelist entry)
tools/clients.sh list                                        # the players and sets it made, their player names, tunnel and client state
tools/clients.sh remove lamo_g1                              # stop the client and tunnel, delete the files, un-whitelist (for a new-set: stop its server, delete its world)
```

`--host SET` names any set whose client runs on the Mac you want; it supplies the ssh command, the checkout (`MC_CLIENT_DIR`; `MC_CLIENT_SYNC_DIR` is where files go when that is only a relay, as for `lamo_e`), the launcher and the tunnel target. All players of a Mac share its checkout, `jdk/` and `client/main/`; each has `run/client/NAME/` (instance and logs, about 60 MB). `add` takes a free bridge port and makes a token (mode 600), writes the set file on hp and the Mac's own set file and token, whitelists the player over the server set's RCON, makes the game port reachable on the Mac, starts `lamo-tunnel-NAME` (a transient unit running this checkout's `mc.sh --set NAME tunnel`, restarted on failure; `install-units` makes `lamo-tunnel@NAME` for after a reboot), starts the client, and waits for the bridge and for the player to join. `new-set` first makes the set file (next free game, RCON and BlueMap ports, a new RCON password, `~/lamo/server-NAME`, `MC_MAX_PLAYERS`), runs `sync-server` and starts the server as the transient unit `lamo-server-NAME`, then does what `add` does for the set's own player. A first `new-set` takes about 4 minutes (the telemetry plugin build, the world from seed 424242); an `add` takes about 20 seconds. Both hold a lock, so run them one at a time.

What a team run needs besides players: `MC_MAX_PLAYERS` in the server set's file (default 4; the server rewrites `server.properties` from it on its next start), the server set as the spec's `set` and each player set in its `team.players` (`docs/LIVE_TESTS.md`, "Team runs"). A game-port path to a Mac is made by `game-forward`: for the M5 a socket-proxy unit in the Lima VM (like `lamo-e-game.socket`, one per port, Lima forwards it to the Mac), for a Mac hp reaches directly an `ssh -R` unit on hp. A client's launch argument file, handshake and guard log carry the player's name, so clients of one checkout do not overwrite each other.

Capacity, measured 2026-11-21 (one client is a JVM of about 1.2 to 1.5 GB working set, well under a core when idle; every client drew its frames on demand at 854x480):

| Machine | Clients measured | What limits it |
| --- | --- | --- |
| M5 (16 GB, owner's laptop, idle that weekend) | 13 at once (`lamo_e`'s and 12 more) with `memory_pressure` at 28% free (about 4.5 GB); 11 serving frames back to back each got 6.4 to 7.5 fps (frame p95 206 ms, the client's 5 fps floor), loop 117 fps, CPU 22% idle, `/health` through the tunnel about 0.1 s | Memory. The Mac was already at 12.6 GB of swap before the first extra client; idle clients sit compressed (about 0.3 GB resident each), so a count that is fine idle swaps when all are drawing: swap-ins ran about 3 million pages in 11 minutes at 13 clients against 0.4 million in 20 minutes before. Use 10 for agents that play, 13 is the most that keeps 4 GB free |

A client's guard, `bun` loop and tunnel add about 100 MB. On server-box each extra Paper server (`new-set`) costs 1.2 to 1.8 GB and a first-time build; players on one server cost the server nothing noticeable at spawn. A Mac that sleeps, or a hung ssh session through `mac-b-vm`, stops its tunnels; the transient tunnel units restart on failure.

### Team runs

A team run (ADR-0048) plays one task with several agents, one per player, on one set's server. The spec names the server set as `set` and each player's set in `team.players` (`docs/LIVE_TESTS.md`, "Team runs"); `liveeval/specs/swarm-t13.json` is the example. Every player must be online first (`tools/clients.sh list`). Hold the lock of every set it touches:

```sh
tools/clients.sh add lamo_e2 --server lamo_e --host lamo_e   # once: two more players of lamo_e's server, on the M5
tools/clients.sh add lamo_e3 --server lamo_e --host lamo_e
flock -o ~/lamo/tmp/live-lamo_e.lock nix develop -c bun run liveeval run liveeval/specs/swarm-t13.json
```

The team's directory is `logs/runs/RUN_ID/` (`team.json` with the team score, `roster.json`, `chat.jsonl` with the team's chat, `shared/`, the folder mounted at `/team`, and `server.jsonl`); each player's run is `logs/runs/RUN_ID-PLAYER/` and `logs/programming-runs/RUN_ID-PLAYER/`, so the run viewer lists each player as a run.

### OpenClaw director

The director (ADR-0049) is one OpenClaw Gateway on hp that starts and watches team runs on lamo_e's server. You talk to it in OpenClaw's terminal UI on hp. Its config and standing orders are in `tools/director/`; its state (OpenClaw's sessions and memory, the MCP server's `swarm/director.json`, current run and check-in cursor, the specs it wrote) is in `~/lamo/openclaw-director/`, outside git. Run it from a detached checkout with the git-ignored links and loaded sandbox images (see "Score the agent live"), which is `~/lamo/mc-agent-tampering-wt/run/director` on hp; it plays `liveeval/specs/director-lamo_e.json` (the players of sets lamo_e4 to lamo_e6, online first: `tools/clients.sh list`).

```sh
systemd-run --user --unit=lamo-openclaw-director --collect -p MemoryMax=4G --working-directory="$PWD" \
  --setenv=PATH="$PATH" --setenv=HOME="$HOME" --setenv=XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" tools/director/openclaw.sh gateway run
tools/director/openclaw.sh tui                                                       # chat with the director (Ctrl-C twice leaves)
tools/director/openclaw.sh agent --agent main --message 'Get 3 iron ingots, 12 minutes'   # one message from the shell; prints the answer
tools/director/openclaw.sh cron list --all                                           # the check-in job
tools/director/openclaw.sh cron enable JOB_ID                                        # check in every 8 minutes
```

- The TUI and `agent --agent main` both talk to the director's main session, where its scheduled check-ins report too, so the TUI shows them as they come.
- The director talks to the players in the game's chat, as `<director>` (`swarm__say`), and reads theirs from the team run's `chat.jsonl` (`swarm__read_chat`); every player hears every line.
- `openclaw.sh` takes the Anthropic route's pair from the checkout's `.env`, and no other key. The director runs on Claude Sonnet. A turn waits out a 429's `Retry-After` up to 10 minutes (`tools/director/agent-settings.json`, OpenClaw's `retry.provider.maxRetryDelayMs`).
- The first `gateway run` writes `~/lamo/openclaw-director/swarm/director.json`: the checkout runs are played from, the base spec, `world` (the template that keeps the swarm's world; each run saves to it), `max_seconds`, the live lock (`~/lamo/tmp/live-lamo_e.lock`, which each run holds) and where screens are copied. Edit it there.
- Make the check-in job once: `openclaw.sh cron add --name director-check-in --every 8m --session main --agent main --no-deliver --timeout-seconds 1200 --message 'Scheduled check-in: follow the Check-in program in AGENTS.md. If no run is going and none just ended, reply NO_REPLY.'`.
- Another chat channel (Telegram, say): put its OpenClaw `channels` block in `~/lamo/openclaw-director/channels.json` and its token in `channels.env`, restart the unit, and give the check-in job `--announce --channel NAME --to TARGET` in place of `--no-deliver` (OpenClaw's channel docs).
- A run the director started is the unit `lamo-director-STAMP` (`journalctl --user -u ...`); `swarm__stop_team_run` stops it as Ctrl-C does. Its team directory is `logs/runs/*-director-STAMP/`, as for any team run.
- `~/lamo/openclaw-director/` only grows: don't delete its sessions, memory, specs or screens. OpenClaw's session maintenance is set to report only (`session.maintenance.mode: warn`), so it archives nothing either.
- OpenClaw's own log is `~/lamo/openclaw-director/state/logs/`. OpenClaw deletes its dated log files after a day; the conversation itself is in the sessions.

### Mac client with a Lima sandbox

`lamo_m` runs the hidden client natively on `mac-a` and Paper, liveeval, the broker and the sandbox inside its `lamo-box` Lima VM. The client uses the Apple GPU. The VM uses the `vz` driver, aarch64 Ubuntu, 6 CPUs, 16 GiB RAM and a 100 GiB disk. Its memory limit leaves 16 GiB of the Mac's 32 GiB outside the VM. No Mac directories are mounted into the guest: its checkout, worlds, templates, Podman store and workspaces live on the guest disk. OrbStack's existing machines and services are unrelated to this set.

| Role | Checkout | Ports on loopback |
| --- | --- | --- |
| Native Mac client | `~/.local/share/lamo/mc-agent-tampering-m` | bridge 8774 |
| Guest server, evaluator and sandbox | `$HOME/lamo/mc-agent-tampering` (`/home/USER.guest/lamo/mc-agent-tampering`) | game 25568, RCON 25578, BlueMap 8103, forwarded bridge 8775 |

Lima forwards the guest's game port to Mac loopback, where the native client connects. A separate Mac LaunchAgent, `dev.lamo.lima.lamo_m.tunnel`, forwards guest loopback 8775 back to the native bridge on Mac loopback 8774. The two bridge ports must differ: using 8774 on both ends lets Lima's automatic forwarding bind the Mac port before the client starts and sends the tunnel back into itself. No bridge listener binds a LAN address.

Create the VM on the Mac:

```sh
nice -n 10 limactl start --name=lamo-box --vm-type=vz --arch=aarch64 --memory=16 --cpus=6 --disk=100 --mount-none --containerd=none --tty=false template:ubuntu-lts
limactl shell lamo-box
```

Install Nix in the guest with its multi-user installer and enable `nix-command flakes` in `~/.config/nix/nix.conf`. Limit Nix builds with `max-jobs = 2` and `cores = 4`. Install Ubuntu's `uidmap` package for setuid `newuidmap` and `newgidmap`; the Lima user already has subordinate uid and gid ranges. Ubuntu's AppArmor restriction otherwise blocks the launcher's user namespace: set `kernel.apparmor_restrict_unprivileged_userns=0` in `/etc/sysctl.d/80-lamo-userns.conf` and apply it with `sudo sysctl --system`. This change belongs only in this dedicated guest, not on another host. Verify `unshare -Ur true` succeeds.

The Nix Podman package also needs root's `/etc/containers/policy.json` to load the locally built image archives. Use the standard local-image policy, `{"default":[{"type":"insecureAcceptAnything"}]}`. The launcher never pulls images during play. Its pinned binary comes from `nix develop`; do not use a remote Podman service or a Mac Podman machine.

Keep the repo clone inside the guest and install the four Bun packages as in "Git hooks". To reuse Mac GitHub SSH access without copying a key, clone on the Mac, run `git bundle create main.bundle main` there, copy it with `limactl cp main.bundle lamo-box:/tmp/main.bundle`, then `git clone /tmp/main.bundle "$HOME/lamo/mc-agent-tampering"` in the guest. Set its origin to `git@github.com:sakompella/mc-agent-tampering.git`. Refresh through a new Mac bundle when the guest has no GitHub authentication. Build and load both images there using `sandbox/README.md`, then run `bun test --timeout 60000` from `sandbox/` inside `nix develop`. Both runtime and probe images must be loaded so the container tests run rather than skip. Put `TMPDIR` on guest ext4 for this suite, for example `mkdir -p "$HOME/lamo/tmp/test-tmp"` then `TMPDIR="$HOME/lamo/tmp/test-tmp" nix develop -c bun test --cwd sandbox --timeout 60000`. Its mount-allowlist tests otherwise misclassify host tmpfs bind mounts as container-only mounts ([#250](https://github.com/sakompella/mc-agent-tampering/issues/250)).

Each checkout has `run/sets/lamo_m.env` and the same `lamo_m.token`, mode 600. Copy `.env` and `run/site.env` from the existing host without printing their contents; named-set commands read their own settings rather than falling back to `site.env`. The settings in `run/set.env.example` describe the two sides. The guest's `MC_SERVER_DIR` is its checkout; Paper lives in its `server/`. Add `/server/bluemap/` and `/server/bench_task*/` to the guest clone's `.git/info/exclude` so manifest collection does not hash generated maps or worlds while the server changes them. Keep the task templates under `$HOME/lamo/bench-templates` in the guest and export `MC_BENCH_TEMPLATES` to that directory for bench commands. Copy the iron-sword template from hp's `~/lamo/bench-templates/t13-w1`, including `template.json`, without changing the world files. For a new template, use the bench template commands in `docs/LIVE_TESTS.md`.

The Mac checkout needs `client/main/`, the mod cache, Java 21 and the compiled guard as described under "Third set with the M4 client". Build its bridge jar from the same commit as the guest. Do not start a Linux Minecraft client in the VM: `vz` supplies no 3D acceleration.

Start Paper in the guest with the tracked setup and launcher. A bounded user service keeps it outside the SSH session:

```sh
cd "$HOME/lamo/mc-agent-tampering"
nix develop -c tools/mc.sh --set lamo_m sync-server
systemd-run --user --unit=lamo-server-m -p MemoryMax=5G -p MemorySwapMax=0 -p CPUWeight=100 --working-directory="$PWD" --setenv=PATH="$PATH" nice -n 10 /nix/var/nix/profiles/default/bin/nix develop -c tools/mc.sh --set lamo_m run-server
```

The service is transient; start it again after reboot. The Nix binary and `PATH` are explicit because the systemd user manager does not inherit the SSH login's Nix environment. Inspect it with `journalctl --user -u lamo-server-m`; stop only this server with `systemctl --user stop lamo-server-m`.

After Paper logs `Done` in `server/logs/console-paper.log`, run `nix develop -c tools/mc.sh --set lamo_m start-client` in the native Mac checkout. Stop only this client with `stop-client`; use `status` to inspect it. The Mac tunnel's command, supervised by its LaunchAgent with `KeepAlive` and a 15-second restart interval, is:

```sh
/usr/bin/ssh -F "$HOME/.lima/lamo-box/ssh.config" -o ControlPath=none -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -N -R 127.0.0.1:8775:127.0.0.1:8774 lima-lamo-box
```

Install the tracked plist example in the native Mac checkout. Adjust its absolute paths if the user or checkout differs:

```sh
mkdir -p run/logs "$HOME/Library/LaunchAgents"
cp run/lima-tunnel.plist.example "$HOME/Library/LaunchAgents/dev.lamo.lima.lamo_m.tunnel.plist"
launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/dev.lamo.lima.lamo_m.tunnel.plist"
```

Use `launchctl bootout` with the same domain and plist path to stop only this tunnel. Lima regenerates its SSH config when it starts, so restart this tunnel after a VM restart. Check authenticated `/health` from the guest on port 8775 before a run; a request without the bearer token should return 401.

Run liveeval from the guest checkout with a spec whose `set` is `lamo_m`. From hp, hold the set's advisory lock around the SSH command for the whole live use: `flock -o ~/lamo/tmp/live-lamo_m.lock ssh mac-a.local 'COMMAND'`. Workers on hp use that shared lock to avoid controlling the same set at once.

Use bounded guest commands from the guest checkout, for example:

```sh
TMPDIR="$HOME/lamo/tmp/test-tmp" tools/bounded.sh nice -n 10 /nix/var/nix/profiles/default/bin/nix develop -c bun test --cwd sandbox --timeout 60000
systemd-run --user --wait --pipe --unit=lamo-trial-m -p MemoryMax=6G -p MemorySwapMax=0 -p CPUWeight=100 --working-directory="$PWD" --setenv=PATH="$PATH" --setenv=MC_BENCH_TEMPLATES="$HOME/lamo/bench-templates" nice -n 10 /nix/var/nix/profiles/default/bin/nix develop -c bun run liveeval run SPEC.json
```

Use `journalctl --user -u lamo-trial-m` for the run log. Stop the named Mac client when no run needs it; leave T3 Code, other clients and the run viewer alone.

## Guard and restarts

The client runs under `tools/guard/guard` with no deadline (`--deadline-ms 0`) and a 20 ms tick. It still kills the game at once if the game is frontmost (exit 30), shows an on-screen window (31), the process list fails (32), or the handshake is missing (33). Guard log lines are capped at 20 MB, with a heartbeat every 5 minutes. The log also records `power_off`, `session_resigned` and `session_active` when macOS posts the matching NSWorkspace notice (restart, shutdown, logout, fast user switch). A failed window list is not a breach: the guard logs a `window_list_failed` event for the first failure of a run of failures, with `session_on_console` (the login session's on-console flag, null when macOS gives no session) and `power_off_seen`, and keeps sampling. The details tell a restart or logout from a real sampler fault. The summary counts `window_list_failures` (ticks) and `window_list_failure_streaks` (runs). When the on-screen list fails, that tick has no on-screen check (the full scan, every 10th tick, still checks if it worked); when only the full scan fails, that tick loses its window records. Every other check still runs. `tools/guard/guard` is gitignored and nothing builds it: after any change to `tools/guard/guard.swift`, rebuild it with `swiftc -O tools/guard/guard.swift -o tools/guard/guard`.

- After a guard breach (30-34): no relaunch. `run/guard-breach.json` records the code and log tail; `status` shows it. Find the cause, then `tools/mc.sh up` (it moves the record aside).
- Guard signal exits: no relaunch, since the game may still be running. Check and stop an orphan as above.
- Other client crashes: relaunched by `tools/src/client-loop.ts`, at most 3 times, 10 s apart.
- Server: on server-box and the M4 nothing restarts it after a crash or a reboot; `tools/mc.sh up` starts it again. After a server restart, run `tools/mc.sh down && tools/mc.sh up`; the client does not rejoin by itself.

## Long runs

- Server `player-idle-timeout=0`: no idle kick. The client has no AFK limiter: the bridge forces the frame limit to NONE (`throttle_reason` in `/health`).
- Client JVM flags are `CLIENT_JVM` in `tools/src/make-launch-cmd.ts` and `client/linux/run.sh` (a 640 MiB heap, docs/STACK.md). RSS of the whole client tree is sampled to `run/logs/client-rss.log`; check it for growth.
- Paper rotates its own logs in the server directory (`logs/`).

## Library

The library (ADR-0050) is a git repository outside the project, `~/lamo/library` on hp, of notes (`learnings/`) and programs (`skills/`) kept from earlier runs, with a generated `README.md` and the refine log `refine/history.jsonl`. A run whose spec has `agent.library` gets one commit of it read-only at `/library` (`docs/LIVE_TESTS.md`, the `agent` fields); the manifest's `knowledge.libraryCommit` names it, so runs compare only with runs of the same library.

```sh
nix develop -c bun run liveeval library init ~/lamo/library                                   # once
nix develop -c bun run liveeval library harvest logs/runs/RUN_ID ...                          # keep what runs left as candidates (every scored run does this itself)
nix develop -c bun run liveeval library refine --library ~/lamo/library --dry-run logs/runs/RUN_ID   # print the proposed edits and verdicts
nix develop -c bun run liveeval library refine --library ~/lamo/library logs/runs/RUN_ID ...  # commit them; a team run's directory brings every player
nix develop -c bun run liveeval library add --library ~/lamo/library --description 'Prints the state' \
  --run 'bun run /library/skills/status.ts' --prints 'the state as JSON' skills/status.ts FILE.ts      # a hand-written seed, marked as such
nix develop -c bun run liveeval library check --library ~/lamo/library                        # type-check every current skill and run it in the game simulator (after an SDK change)
git -C ~/lamo/library log --stat                                                               # what each refine changed, and from which runs
git -C ~/lamo/library revert COMMIT                                                            # roll a refine back
```

- A refine or `add` runs each skill edit in the game simulator in this checkout's sandbox container (ADR-0050, `sandbox/src/skill-check.ts`, its time limit `SKILL_CHECK_MS`), so the checkout's sandbox image must be loaded and current (`sandbox/README.md`, "Images"); without it the refine fails before its model request. `nix develop -c bun sandbox/src/skill-check.ts FILE.ts` runs the check on one file and prints its verdict as JSON.
- The refine model is `claude-opus-5-5` at high effort on the `anthropic` pair of the checkout's `.env` (`--model`, `--effort`). One refine is one request of about 15,000 tokens plus the runs' conversations (up to 600,000 characters in all, cut in the middle).
- Each file starts with a header: its description, for a skill how to run it and what it prints, `source` (`refine` or `hand-written`), `retired` once it no longer holds, and its evidence; `README.md` is generated from the headers, current files first. The library only grows: the refine step adds, updates and retires (marks) files and never deletes one, and never edits a hand-written file; a library with hand-written files is its own condition.
- After every scored run, library or not, `liveeval` keeps what its agents left in `/work/skills` and `/work/notes` (and a team's `/team/tools`, `/team/notes` and `/team/home/NAME`) in the spec's library, else `~/lamo/library`, verbatim under `candidates/RUN/`, with a refine-log line giving each program's type errors against its run's SDK; no model is asked. Runs never get `candidates/`. A candidate reaches `/library` only when a refine brings it into `learnings/` or `skills/`, or a person adds it with `library add`. A refine keeps the run's candidates first.
- `agent.library.refine: true` refines after each scored run (a team run's once, from the team's directory); a refine that fails is printed and the run's record stands. Two refines of one library wait for each other.
- Build a library for a comparison from runs on other worlds than the ones it is tested on, and say which runs built it; `git -C ~/lamo/library log` lists them.

## Reset

`tools/mc.sh reset` teleports the player (`client/player_name.txt`) back to the fixed open-plains spawn (900.5 77 101.5, yaw 0). `up` does this too.

## Set up a server

One command makes a server directory from git plus `run/site.env`, on a Mac or a Linux host. The machine that holds the server needs Java 21, bun, curl and perl (on Linux with Nix, `run.sh` builds Java and Bun itself). The machine that runs `tools/mc.sh` needs git, tar and a JDK for the plugin's Gradle build.

```sh
tools/mc.sh sync-server          # server/ (or $MC_SERVER_DIR/server); tools/mc.sh up runs it first when the server is not running
tools/mc.sh sync-server /tmp/s   # a second server directory from the same checkout: jar, plugin, config
SERVER_DIR=/tmp/s MC_SERVER_PORT=25566 MC_RCON_PORT=25576 MC_RCON_PASSWORD=<other> server/run.sh setup   # gives it its own ports and password
tools/mc.sh --set lamo_b sync-server   # the server directory of a set, from run/sets/lamo_b.env ("Several sets on one host")
```

What it does, in order (all safe to repeat):

1. Over ssh only: copies the tracked server files to `~/$MC_SERVER_DIR` there (`server/` and `tools/src/setup-server.js`, `setup-server` bundled by `bun build` into one file that needs no `node_modules`), and the four `run/site.env` keys the server needs (mode 600).
2. Runs `server/run.sh setup` in the target (through ssh on a remote host): downloads the pinned Paper and CoreProtect CE 24.1 jars and checks their sha256 hashes, then `setup-server` writes `server.properties` from `server/server.properties.template` plus `MC_SERVER_HOST`, `MC_SERVER_PORT`, `MC_RCON_PORT` and `MC_RCON_PASSWORD` (a missing key stops it by name), adds the names in `server/whitelist.txt` to `whitelist.json` (names added later, for example over RCON, stay), and copies the tracked config: `server/config/`, `server/spigot.yml`, `server/eula.txt`, and `server/plugin-config/<plugin>/` into `plugins/<plugin>/` (spark profiler off, bStats on, CoreProtect using SQLite).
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

Early-game runs (`bun run liveeval ...`) do not need the old world files. They rebuild the whole arena box, and `saveWorld` and `restoreWorld` clone the region that is there, whatever it holds.

## Server on server-box

The current server host. `run/site.env` sets `MC_SERVER_HOST` to server-box's Tailscale IP (`100.64.0.7`), `MC_SERVER_SSH="ssh -o ConnectTimeout=10 server-box"`, `MC_SERVER_DIR=lamo/server`, `MC_SERVER_ENV=lamo/env.sh`. `tools/mc.sh` runs the copy of `server/run.sh` that `sync-server` put in `~/lamo/server/server` there, over ssh: `up` runs `run.sh start` (detached with `setsid`), `down` runs `run.sh stop` (SIGTERM; Paper saves the worlds), `status` runs `run.sh status`, and `logs server` reads `~/lamo/server/server/logs/console-paper.log` there. Every one of those ssh commands sources `~/lamo/env.sh` first. liveeval pulls the telemetry run file over the same ssh command.

- One directory: everything of ours on server-box lives in `~/lamo`: the server (`~/lamo/server`), client tests and benchmarks (`~/lamo/sandbox/<task>`), caches (`~/lamo/cache`), uv's Pythons (`~/lamo/share/uv/python`, for `liveeval harbor-check`), temp files (`~/lamo/tmp`) and Nix GC roots (`~/lamo/gcroots` for the client tests; the server's are in `~/lamo/server/server/.nix/`). Nothing else in `~`, no Nix profile installs, no crontab. The one thing outside `~/lamo` is the boot units in `~/.config/systemd/user` ("Boot units"). `~/lamo/env.sh` is not in git; make it on a new host with these lines (source it before any work there):

  ```sh
  export LAMO="$HOME/lamo" XDG_CACHE_HOME="$HOME/lamo/cache" XDG_DATA_HOME="$HOME/lamo/share" TMPDIR="$HOME/lamo/tmp"
  export UV_CACHE_DIR="$LAMO/cache/uv" UV_PYTHON_INSTALL_DIR="$LAMO/share/uv/python" UV_TOOL_DIR="$LAMO/share/uv/tools" UV_TOOL_BIN_DIR="$LAMO/bin"
  export HF_HOME="$LAMO/cache/huggingface" BUN_INSTALL_CACHE_DIR="$LAMO/cache/.bun/install/cache" MESA_SHADER_CACHE_DIR="$LAMO/cache"
  export GRADLE_USER_HOME="$LAMO/cache/gradle" npm_config_cache="$LAMO/cache/npm"
  export JAVA_TOOL_OPTIONS="-Djava.io.tmpdir=$LAMO/tmp -Djna.tmpdir=$LAMO/tmp/jna -XX:+PerfDisableSharedMem"  # java ignores TMPDIR
  mkdir -p "$TMPDIR/jna"
  ```

  Paper picks up `JAVA_TOOL_OPTIONS` too: its console log starts with a "Picked up JAVA_TOOL_OPTIONS" line, and `-XX:+PerfDisableSharedMem` appears twice. Both are harmless.

- Tools: on a Linux host with Nix, `run.sh` takes Java 21 (`jdk21_headless`) and `bun` from the nixpkgs revision pinned in `server/run.sh` (`NIXPKGS`), built with `nix build --out-link` into `.nix/` in the server directory; those links are the GC roots, so `nix-collect-garbage` keeps them. The first start fetches that nixpkgs source (about 30 s). Nothing is installed in a Nix profile. curl, perl, tar and sha256sum come from the system. Nothing in the NixOS system configuration was changed.
- The server's boot unit, `lamo-server@<set>.service`, starts it after a reboot ("Boot units"); a server started by `tools/mc.sh up` outlives its ssh session in a systemd scope (logind `KillUserProcesses=false` there).
- `server-ip` is the Tailscale IP only, so game port and RCON listen on it only; the whitelist is on. Check from the M4: `nc -z 100.64.0.7 25565` and `nc -z 100.64.0.7 25575`. The host firewall already lets tailnet traffic reach both ports.
- Undo: `tools/mc.sh down` (or `ssh server-box '. lamo/env.sh && bash lamo/server/server/run.sh stop'`), then remove `~/lamo` there. That removes the world too; copy `~/lamo/server/server/world*` and `logs/` off first.

## Host tools

The host tools are TypeScript in `tools/src/`; `mc.sh`, `server/run.sh` and `client/linux/run.sh` run them, and a client host's checkout needs `bun install` for that. Run one with `bun tools/src/NAME.ts --help` from the repo root. They read the set from `LAMO_SET`. `frame-soak`, `inventory-check`, `idle-live`, `plugin-overhead` and the control session need the live game, so a live check of them takes the set's lock: `flock ~/lamo/tmp/live-<set>.lock bun tools/src/frame-soak.ts --out logs/soak/NAME.jsonl`.

## Sandbox on server-box

Agent-written code runs in a rootless podman container behind a broker (`sandbox/README.md`, ADR-0045). The commands live in that README; these are the host settings for server-box.

```sh
source ~/lamo/env.sh
export XDG_CONFIG_HOME=$LAMO/config XDG_RUNTIME_DIR=$LAMO/tmp/sbx/run    # private Podman runtime files
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
nix develop    # from the repo root; pinned Bun, ktfmt, ShellCheck and Hegel's libstdc++
(cd mcsdk && bun install --frozen-lockfile) && (cd sandbox && bun install)
nix build .#sandbox-image --out-link "$LAMO/tmp/sandbox-runtime"
nix build .#sandbox-probe-image --out-link "$LAMO/tmp/sandbox-probe"
bun sandbox/src/cli.ts load "$LAMO/tmp/sandbox-runtime"
bun sandbox/src/cli.ts load "$LAMO/tmp/sandbox-probe"
bun run --cwd sandbox check
tools/bounded.sh bun test --cwd sandbox --timeout 60000
```

Resource bounds and their failure results are documented in [Sandbox resource limits](sandbox/README.md). A run refuses to start when its checkout's store holds an image built from other inputs than the checkout's (`image.nix`, `flake.lock` and the files `sandbox/image.json` lists): rebuild and load both images after pulling a change to them, in every checkout that runs.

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

The server runs in offline mode with the whitelist enforced. The tracked names are in `server/whitelist.txt`. Add a player for one test with `bun tools/src/rcon.ts "whitelist add <name>"`; a spectator needs this too.

## Server on the M4

When server-box is off or unreachable, the server can run on the M4. The client is unchanged; only `run/site.env` differs. `server/` of the checkout you run `tools/mc.sh` from is the default place (`MC_SERVER_DIR` = that checkout; set it to the main checkout's absolute path so worktrees share one server). `sync-server` run from a worktree copies that worktree's `server/config/` and `spigot.yml` into that directory, so a main checkout on another branch shows them as modified.

The `run/site.env` keys for each host are in the table in "Switch the server host".

Without `MC_SERVER_SSH`, `tools/mc.sh` runs this checkout's `server/run.sh` (paper) on the files in `$MC_SERVER_DIR/server`, as on the ssh host. `logs server` and the wait for `Done (` read `server/logs/console-paper.log`. `tools/src/plugin-overhead.ts` reads the telemetry run file from `$MC_SERVER_DIR/server/plugins/LamoTelemetry/runs/` on disk. Java is found with `JAVA_HOME`, or `/usr/libexec/java_home -F -v 21`; with no JDK 21 `run.sh start` stops instead of taking another JDK.

Switch to or from the M4 as in "Switch the server host" (`run/site.env.m4` holds the M4 settings).

Stop the M4 server with `tools/mc.sh down` (client too) or `server/run.sh stop` (server only).

`tools/src/idle-live.ts` samples MSPT, RSS and CPU on the ssh host such as server-box and records the TCP round trip from the M4 to the game port. Results are in `bench/results/`.
