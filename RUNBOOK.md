# Runbook: the Minecraft stack

To check the stack, run a short live eval (`bun run liveeval run liveeval/specs/smoke.json`, 2 minutes on `lamo_b`).

Machine roles (`CONTEXT.md`): a server host, a Linux machine that runs the sets' Paper servers, the evaluator, the broker, the sandbox and the run viewer, and can run hidden clients too ("Client on a Linux host"); Mac client hosts, which run hidden clients natively, one LaunchAgent each; and an inference host. A Mac can also host a set whole, with its server and sandbox in a Lima VM ("Mac client with a Lima sandbox") or with its server in an Apple Container and no sandbox ("A set on a Mac with its server in an Apple Container"), or host the default server ("Switch the server host"). `docs/ARCHITECTURE.md` says what the parts are.

The Paper server is started with `server/run.sh` in its server directory, by a boot unit or by `tools/mc.sh up` ("Boot units", "Server on a Linux host"). On a Mac the hidden client runs as a user LaunchAgent, `dev.lamo.mc.client`, in `gui/$(id -u)`.

Settings that differ by machine (server address, ports, RCON password, ssh command) live in `run/site.env` and `run/sets/NAME.env`, which are not in git; `run/site.env.example` and `run/set.env.example` document every key. Which of your machines holds which role and set, with their ssh names, addresses, ports, LaunchAgent labels and checkouts, goes in `run/machines.md`, also untracked; copy its shape from `run/machines.md.example` and keep it current when a set moves. Commands below name machines by role (`SERVER_HOST`, `MAC`) and sets by example names; take the real ones from that file.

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

Pre-commit runs `tools/verify.sh --staged`, the merge gate's checks without its tests (AGENTS.md, "Checks"; `tools/src/verify.ts` lists them). It reads staged contents, copied from the index to a temporary directory under `.verify/`, so unstaged edits are not linted; the type check needs the whole package, so it reads the working tree and the package's `bun install`. A deleted or moved file selects its package as an edited one does, in the hook and the merge gate, and only files still there are linted. The hook runs ktfmt on staged Kotlin but not detekt, which needs a Gradle run; the merge gate runs it. A staged lint or format config, or a staged root `package.json` or `bun.lock`, checks every tracked `.ts` and `.tsx` file. Tools come from the root `node_modules/.bin`, then PATH, then `nix develop`; in the hook an unavailable tool prints one skip line, in the merge gate it fails the step. Run commits inside `nix develop` when the installed Oxlint needs Bun for its JavaScript plugins. No pre-push hook is installed.

Run `(cd tools && bun test test/git-hooks.test.ts)` inside `nix develop` to test the hooks against scratch Git repositories.

On a Linux host with a systemd user manager, run the merge gate, test suites and builds that agents start through `tools/bounded.sh COMMAND...`, for example `tools/bounded.sh nix develop -c tools/verify.sh`. It puts the command in its own systemd scope limited to 8 GB of memory, no swap and 4096 tasks, so a runaway command, such as a launcher script that runs its own file, ends at the task limit with `fork: Resource temporarily unavailable` and does not grow to 9,000 processes and 8 GB. `BOUNDED_MEMORY_MAX` and `BOUNDED_TASKS_MAX` change the limits.

## Land a branch

From the checkout that has `main` checked out, land a worker's branch from its worktree:

```sh
tools/land.sh BRANCH "SUMMARY"
```

It rebases the branch on `main` in its worktree, unless `main` is already in it, and installs the packages its lockfiles name. It runs `main`'s merge gate there under `tools/bounded.sh`, so a branch that changes the gate is still checked by the one on `main`, with the tools of the branch's own `flake.nix`; the gate builds and loads the sandbox images when the sandbox's tests run. It merges with `--no-ff` and the message `Merge branch BRANCH: SUMMARY`, or fast-forwards a branch of one commit (ADR-0031). Then it removes the worktree, with its launcher state and that state's podman pause process; the branch stays. It stops at a rebase conflict, a failed gate or a `main` that moved while the gate ran, and changes nothing on `main` then. It pushes `main` only with `--push`. The gate runs as the scope `lamo-gate-BRANCH.scope` (each character of BRANCH other than a letter, digit, `_`, `.` or `-` becomes `-`; `BOUNDED_UNIT` in `tools/bounded.sh`). Stop it with `systemctl --user stop lamo-gate-BRANCH.scope`, never with `pkill` by command line: every gate has the same one.

## Commands

```sh
tools/mc.sh up           # if the server is not running: sync-server (which builds the plugin with Gradle), then start it (run.sh over ssh, or run.sh on this machine) -> wait for Done -> RCON scene -> hidden client -> wait for /health
tools/mc.sh down         # stop the client, then the server (run.sh stop; SIGTERM; Paper saves the worlds)
tools/mc.sh status       # client launchd state, server state, bridge /health, client RSS, latest guard events, any breach
tools/mc.sh logs [-f] [server|client|guard]   # server logs: console-paper.log in the server directory (over ssh, or on this machine)
tools/mc.sh reset        # put lamo back at the spawn
tools/mc.sh stop-client     # stop only the hidden client; start-client starts it again without touching the server
tools/mc.sh restart-client  # restart only the hidden client: launchctl kickstart -k on the Mac; on Linux systemctl --user restart lamo-client@SET where that unit is enabled, else client/linux/run.sh stop and start
                            # start-client and restart-client then wait for the player to join, restart a client that did not (3 starts in all), and fail if it never joins
tools/mc.sh sync-server [DIR]  # make a server directory from git + run/site.env: Paper jar (pinned, hash-checked), server.properties, whitelist, tracked config, lamo-telemetry jar. over ssh (the server host): copies the tracked files there first. DIR defaults to $MC_SERVER_DIR/server and over ssh can be nothing else; safe to repeat
```

`mc.sh` reaches the server host with `MC_SERVER_SSH` from `run/site.env`. Without `MC_SERVER_SSH` the server runs on the local machine; see "Server on a Mac" for the native Mac setup, "Mac client with a Lima sandbox" for `lamo_m` and "A set on a Mac with its server in an Apple Container".

On a Mac, `mc.sh` runs the local client as a LaunchAgent. On Linux it uses the set's boot unit `lamo-client@SET` when `install-units` enabled it ("Boot units"), else `client/linux/run.sh`. With `MC_CLIENT_SSH`, it starts the client on that host, using `MC_CLIENT_PLATFORM=Darwin` for a remote Mac. See "Client on a Linux host" and the named-set instructions below.

`up` is safe to repeat. It sets noon, clear weather, `spawn_mobs false`, `advance_time false`, `advance_weather false`.

`up` does not install the client mod. After the mod changes (`mod/`), rebuild it and the instances, then restart (on a Mac, build with `cd mod && ./gradlew build` instead of `build-mod`):

```sh
client/linux/run.sh build-mod && bun tools/src/setup-instances.ts && tools/mc.sh down && tools/mc.sh up
```

`setup-instances` rewrites each instance's `mods/`, `config/lamo.json` and `options.txt`. For a Linux FPS experiment, set `MC_CLIENT_FPS=60` in the launcher environment or pass `--fps-limit 60` to `client/linux/run.sh prepare` or `start`. This disables on-demand drawing and caps continuous drawing at the requested 10 to 250 FPS. The flag overrides the environment, which overrides the set file. With a supervised client, apply the environment to both `prepare` and `run`. Remove the override and prepare and restart again to restore on-demand drawing. Direct instance setup accepts `--instance sodium-min --fps-limit 60` too. The template `client/options.template.txt` lists only the settings that differ from the 1.21.11 defaults; the game fills in the rest and rewrites `options.txt` with every setting, so `client/sodium-min/options.txt` is not tracked. If the client keeps exiting with status 1, check `run/logs/client.log`.

## Score the agent live

```sh
bun run liveeval run SPEC.json        # the run a spec names: an early-game, reach or bench task, or free play, by the agent or a human (docs/LIVE_TESTS.md, "The run spec"; examples in liveeval/specs/)
bun run liveeval restore               # undo what a run that was cut short left on the server, whatever it played
bun tools/src/human-client.ts --server HOST:PORT [--username human_a]   # a visible client for a person: makes ~/lamo/human-client/instance (Sodium from client/mods.json, client/options.template.txt) if missing, then starts it; delete that folder to start over
bun run liveeval bench template T3     # a bench task's world, made once before its runs (docs/LIVE_TESTS.md, "Bench tasks")
(cd sandbox && bun src/cli.ts reconcile ../logs/programming-runs/RUN_ID)   # settle an agent run whose runtime died; prints the restore above with its --set
JAVA=$(command -v java) bun tools/src/game-files.ts                     # the game's data, assets and data generator reports from your own client (client/main) into run/game-files, which git ignores; JAVA is a Java 21 (server/.nix/jdk21_headless/bin/java after `server/run.sh start`). Game files are never committed
bun tools/src/wiki.ts                                                   # the game wiki for `agent.wiki: true` (ADR-0051): ~/lamo/wiki/1.21.11, from run/game-files
```

It needs the stack up (`tools/mc.sh up`). The agent runs from `sandbox/` (`docs/LIVE_TESTS.md`, "The agent"). The scene, the scoring and the arena lock are in `docs/LIVE_TESTS.md`.

The model endpoints are pairs in the repo root `.env`, as `.env.example` lists them (ADR-0007): `ANTHROPIC_*` for Claude, `OPENAI_*` for GPT and `TYPESAFEAI_*` for `ai.decide`, each an Anthropic-, OpenAI- or TypeSafe-compatible base URL and its key, and `ANTHROPIC_CUSTOM_HEADERS` and `OPENAI_CUSTOM_HEADERS` for extra request headers (`sandbox/README.md`, "AI routes"). Calls are priced at the models' list prices unless the run's AI config gives `prices`, for reports only; a model with neither runs, and its calls' cost is recorded as unknown. The agent loads that file with `bun --env-file=../.env`. A variable already exported in the shell takes precedence over the `.env` file, so do not export these variables in the shell.

## Inventory, container and crafting live check

A scripted check of slot clicks in the inventory, a chest and the 2x2 crafting grid, with no model call, normally 10 to 30 seconds. Run it from the shared checkout with the stack up and no other agent playing:

```sh
bun tools/src/inventory-check.ts [--out logs/runs/NEW-DIR]
bun tools/src/inventory-check.ts --restore  # recover an interrupted check
```

It takes the arena lock, saves the arena through the evaluator's clone and restore path, and builds a stone floor and a chest in it; two barrels in the saved arena hold copies of the player's slots, and the player's pose, mode and hotbar slot are put back at the end. `--bridge` and `--token-file` default to the set's. It writes a new run directory with `summary.json`, `checks.jsonl` and the evidence (`--out` must not exist) and exits 0 only on success, cleanup included. Run it in the shared checkout, not a worktree, so the lock and recovery records are shared.

If the process is killed, or the server or client disconnects during cleanup, keep `run/inventory-check.json`, the arena backup and both barrels, and run `--restore` once the stack is healthy. While that record exists, `bun run liveeval restore` and new arena runs refuse, on every set of the server, since restoring the arena first would remove the barrels. Never delete run logs to reset a failed check.

## Test bots

Scripted mineflayer bots that act as other players in live tests (ADR-0026). The package is `testbots/`; its README has the live check (`cd testbots && bun run live-check --name tb_alpha`, on the set `LAMO_SET` names, the bot whitelisted first), the script API and the knockback patch note. Run one live check at a time per set.

## Boot units

On a Linux host with a systemd user manager and linger (`loginctl enable-linger $USER`), user units bring the stack back after a reboot. `tools/src/boot-units.ts` writes them into `~/.config/systemd/user/`, so they hold this checkout's path and `~/lamo/env.sh` (sourced by `tools/with-env.sh` when the file exists):

| Unit | Runs | For |
| --- | --- | --- |
| `lamo-server@SET.service` | `tools/mc.sh --set SET run-server` (`run.sh setup`, then `server/run.sh run`); up once the server answers RCON | each set whose server runs on this host (no `MC_SERVER_SSH`) |
| `lamo-client@SET.service` | `client/linux/run.sh prepare`, then `run`, with `--set SET`; after and restarted with the set's server | each set with a client that runs on this host (no `MC_CLIENT_SSH`) |
| `lamo-replay@SET.service` | `tools/mc.sh --set SET run-replay`, the recording proxy (`tools/src/replay-proxy.ts serve`) | each set whose server runs on this host and has `MC_REPLAY_PORT` ("Replays of a set") |
| `lamo-tunnel@SET.service` | `tools/mc.sh --set SET tunnel` | each set with a client and `MC_CLIENT_PLATFORM=Darwin` |
| `lamo-idle.timer`, `lamo-idle.service` | `tools/mc.sh idle-stop` every 5 minutes ("Idle stop") | the host |
| `lamo-viewer.service` | the run viewer on `127.0.0.1` and the tailnet address, port 8771 | the host |

`tools/mc.sh` finds Bun and the JDK itself (the ones `server/run.sh` pins) when a unit starts it outside `nix develop`. A set whose client runs on a Mac gets a server unit and a tunnel unit on the server host; its client stays a LaunchAgent on the Mac. A named set has a client when its file sets `MC_CLIENT_PORT` (the default set always has one); a set without it is a server only and gets no client or tunnel unit ("Several sets on one host").

```sh
tools/mc.sh install-units          # writes the files, daemon-reload, enable; starts nothing. Run again after a pull that changes a unit
XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user start lamo-server@lamo.service lamo-client@lamo.service
XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user status 'lamo-*'
```

A new set's units are enabled by running `install-units` again after its settings file exists. To remove one: `systemctl --user disable --now NAME`.

Servers and clients have `CPUWeight=400` (the default is 100) so that other jobs saturating the host's CPU do not drop the clients' fps (it fell to 22 to 29 without it). The tunnel and the viewer keep the default.

The units use the same start commands as `mc.sh up`, in the foreground (`run.sh run`), and restart on failure after 30 s (tunnel 15 s, viewer 10 s); a client restarts on any exit, so a client the mod's tick watchdog halts (`mod/README.md`, which says what brings a halted Mac client or a client started with `run.sh start` back) starts again. A client unit may take up to 300 s to start, as a llvmpipe set's first start builds its Mesa; a unit installed before that limit keeps the default 90 s until `tools/mc.sh install-units` writes it again. Where a set's client unit is enabled, `mc.sh start-client`, `stop-client`, `restart-client`, `up` and `down` start, stop and restart the client with `systemctl --user`, so the unit's client is the set's only one; a stop also runs `client/linux/run.sh stop`, which ends a client started outside the unit. `mc.sh down` ends the server process its unit supervises, and the unit stays stopped (the server exits 143, which `SuccessExitStatus` accepts); only a crash restarts it. `systemctl --user stop` is the other way to take a set down; `systemctl --user start` brings it back. A boot starts processes only: it does not run `mc.sh up`'s scene rules or place the player; the world, game rules and player position are as the last save left them. Mac clients survive a reboot of the server host but keep a dead server connection: run `tools/mc.sh --set SET restart-client` for each after it.

## Idle stop

The timer `lamo-idle.timer`, off until it is enabled, runs `tools/mc.sh idle-stop` every 5 minutes on the server host. It stops the stack of each server on that host (its client, tunnel, Paper server and recording proxy) once nothing has used it for 60 minutes, and the next run on it starts it again. `MC_IDLE_STOP_MINUTES` in the server set's file changes the limit; `0` means never. The run viewer is not part of a stack and stays up.

```sh
tools/mc.sh install-units                                                        # writes the timer with the other units, but does not enable it
XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user enable --now lamo-idle.timer    # on, from now and after a reboot
XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user disable --now lamo-idle.timer   # off
tools/mc.sh [--set NAME] idle-stop       # one check by hand, of every server here or of one; it can stop a stack
tools/mc.sh --set NAME wake              # start a stack the idle check stopped; does nothing to any other
journalctl --user -u lamo-idle           # what each check found
```

A server is in use, and its count starts again, while any of these holds:

- a liveeval run holds its arena lock, or its run lock (`MC_SERVER_DIR/run/idle/run.lock`), which runs from every checkout of the host share; or the live lock `~/lamo/tmp/live-SET.lock` of it or of a set that plays on it (`MC_PLAYER_OF`). A stage queued behind one of them is covered, since the stage before it holds the lock;
- a player other than its sets' hidden clients is on it: a person, a test bot;
- an agent holds the control session of one of its clients, on the server or not;
- the check cannot tell: the server does not list its players, or the bridge of a connected client does not answer.

A start of the server, and `mc.sh up`, `reset`, `start-client`, `restart-client` and `wake`, count as a use too. After 15 minutes with no check (the timer was off, the host slept) the count starts from the next check.

The check holds all these locks and the server's `stack.lock` from before it looks until the stack is down. A run that starts in that time waits for the arena, then finds the stack stopped and starts it (`readyArena` in `liveeval/src/world-backup.ts`), about a minute with a Linux client. The start is before the run's record and its clock. The worlds are saved (`save-all flush`) before anything stops; a server that does not confirm the save, or that somebody joins meanwhile, is left running.

`MC_SERVER_DIR/run/idle/log.jsonl` has a line per stop (`reason`, the clients stopped, the memory and swap its units used, the steps that failed) and per start. `stopped.json` beside it is there while the stack is down for this reason; `mc.sh down` removes it, so a stack taken down on purpose stays down. A client on a Mac is stopped, and started again, only if it was connected; one that does not start is noted there and holds nobody else up, since a run checks its own clients. A tunnel that `tools/clients.sh` started as a transient unit is left running; a server it started so is stopped, and started again with `server/run.sh start`. `tools/clients.sh add`, `rename` and `remove` start a stopped server first.

Two cases it does not cover. A checkout from before the idle check takes no run lock and cannot start a stopped stack: hold the set's live lock around its runs and run `wake` from a current checkout first. A set whose server is reached over `MC_SERVER_SSH` is checked and started only on the server host, so run `wake` there.

## Run viewer

A read-only page per programming-agent run, live or replayed, for the user, with a stream of each set's client screen when turned on (`run-viewer/README.md`). On the server host it runs as the boot unit `lamo-viewer.service` ("Boot units"), so it survives T3 restarts and reboots, and listens on loopback and the tailnet address, port 8771. By hand, from the repo root: `nix develop --command bun run-viewer/src/server/main.ts --host 127.0.0.1 --host "$(tailscale ip -4)"`.

```sh
XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user status lamo-viewer      # journalctl --user -u lamo-viewer for its log
XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user restart lamo-viewer     # after a pull
```

Open `http://<server host tailnet address>:8771/`.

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
XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user restart lamo-server@lamo_b.service   # run.sh setup moves Paper to 35566; the client reconnects after its server
XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user start lamo-replay@lamo_b.service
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
- Java 21, Aikar's flags with `-Xms256M -Xmx1536M` (`AIKAR_FLAGS` in `server/run.sh`). On a Linux host with Nix the JDK comes from the nixpkgs revision pinned in `run.sh`; on a Mac from `JAVA_HOME` or `java_home -v 21`. `mc.sh sync-server` builds the telemetry plugin with that same JDK (`run.sh java-home`), so no `JAVA_HOME` is needed in the shell. A server in an Apple Container runs the JRE of the image `SERVER_IMAGE` pins, and its plugin is built with the Mac's JDK. Seed 424242.
- On first start Paper moves the nether and end into `world_nether` and `world_the_end`.
- The hidden client stays Fabric 1.21.11 with Sodium, lamo and spark 1.10.170. `client/mods.json` pins spark and its sha512; every instance installs it on Linux and the Mac, with Fabric API for spark's command API dependency.

## Ports and files

| What | Where |
| --- | --- |
| Bridge (HTTP) | `127.0.0.1:8766` in the default native Mac setup, loopback only. Split-host sets forward their own bridge ports ("Several sets on one host"). On a Linux client host, `127.0.0.1:<port>` there, one port and token per set ("Client on a Linux host") |
| Minecraft server | `MC_SERVER_HOST:MC_SERVER_PORT`, the server host's Tailscale IP, port 25565. Bound to that address only, offline mode, whitelist on (`lamo`, the names you add, and any `tb_` test bot or `human_` test name added for a run). |
| RCON | `MC_SERVER_HOST:MC_RCON_PORT` (25575), same bind. Password: `MC_RCON_PASSWORD` in `run/site.env` (`sync-server` writes it into `server.properties`). |
| Server files (over ssh) | `~/$MC_SERVER_DIR/server/`, `~/$MC_SERVER_DIR/tools/`, `~/$MC_SERVER_DIR/run/site.env` there, written by `sync-server`. |
| Site settings | `run/site.env` (mode 600, not in git), documented in `run/site.env.example` |
| Your machines and sets | `run/machines.md` (not in git), shaped like `run/machines.md.example` |
| Bridge token | `run/bridge-token` (mode 600, gitignored) |
| Bridge config | `client/sodium-min/config/lamo.json`, not in git. `tools/src/setup-instances.ts` writes the port, `token_file` (`run/bridge-token`) and a loopback-only `allow`, so the bridge binds loopback and needs the token. `client/lamo.example.json` is the shape for a LAN bind with a token and an allowlist (`mod/README.md`, "Config"). |
| LaunchAgent plists | `run/launchd/` (symlinked into `~/Library/LaunchAgents` while up) |
| Logs | Server: `tools/mc.sh logs server` (`$MC_SERVER_DIR/server/logs/console-paper.log` and `latest.log` beside it). Client: `run/logs/client.log` (rotated, 3 x 10 MB), `run/logs/client-rss.log`, `logs/hidden-client/guard-world-*.jsonl` |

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

## BlueMap for the user and outer-loop agents

`sync-server` installs BlueMap 5.16 for Paper 1.21.11 with a pinned SHA-256 in `server/run.sh`.
Each set serves two maps with perspective, flat and free-flight views and live player markers: `arena`, and `task`, the bench's task world (`bench_task`, docs/LIVE_TESTS.md, "Bench tasks") with no render mask, which shows what the current run has generated from the template and its own saves. `sync-server` installs `maps/task.conf` only when `bench_task/` exists in the server directory and removes it when it does not, because BlueMap lists a map whose world folder is missing and the web page then fails to load it. After a set's first bench run, run `sync-server` again and restart the server (or `/bluemap reload`) to add the task map.
Rendering uses one low-priority thread. The render mask covers the arena plus 32 blocks on every horizontal side
(x 848..952, z 58..172). Nether and End maps are not generated.
BlueMap downloads Mojang's client resources under its accepted EULA.
Generated data and web assets stay in the server's `bluemap/` directory.

`MC_BLUEMAP_PORT` in the set file selects the HTTP port. Its default is 8100 plus the game port minus 25565.
So the default set uses 8100 and a set on game port 25566 uses 8101.
BlueMap 5.16 supports one bind address, not a list. It binds only `MC_SERVER_HOST`, which setup restricts to
loopback or a tailnet IP. Open `http://MC_SERVER_HOST:8100/` (the set's own port), from the server host itself too.
No wildcard, LAN or public listener is used. For a loopback-only tunnel from another host,
use `ssh -L 8100:MC_SERVER_HOST:8100 SERVER_HOST` and open `http://127.0.0.1:8100/`.

An outer-loop agent can read these URLs, replacing the port for the set:

- `http://MC_SERVER_HOST:8100/maps/arena/settings.json` for map metadata.
- `http://MC_SERVER_HOST:8100/maps/arena/live/players.json` for live players.
- `http://MC_SERVER_HOST:8100/maps/arena/live/markers.json` for marker sets.
- The same under `maps/task/` for the task world.

Terrain updates follow saved chunks and can lag the game. These are not run-history endpoints.
The run viewer's heatmap reads a set's low-res tiles from this directory to draw the map under it (`run-viewer/README.md`, "Heatmap"), and its 3D world takes the game's block models and textures from the client jar BlueMap keeps in the set's `server/bluemap/` (`run-viewer/README.md`, "3D world").
The page, its coordinates, JSON and tiles are privileged server data under ADR-0030.
They are for the user and outer-loop agents only. Never pass them into the playing agent's prompts,
workspace, SDK, broker or sandbox. The sandbox has no network and no BlueMap mounts.

Apply changes with `tools/mc.sh --set NAME sync-server`. Restart only the server under the set's live lock,
with the coordinator's permission; the client may need to reconnect separately. Do not use `mc.sh down` to
restart only Paper, since it also stops the hidden client.

## Client on a Linux host

`client/linux/run.sh` runs one hidden client on a Linux host with NixOS's system Mesa, or with software OpenGL on a host without a GPU (`--renderer llvmpipe`, below), detached like `server/run.sh start`: `setsid`, a pid file, logs. On a host with a systemd user manager both start their process in a scope of that manager (`systemd-run --user --scope`), so a game started from a service, such as an agent session under T3 Code, does not die when that service stops or is killed for memory. The client runs under `cage` (a headless Wayland compositor with XWayland) on a chosen render node, at 854x480 by default. Its loop runs at 120 cycles a second and draws a frame only when one is needed, at least 5 a second (`render_on_demand` in `mod/README.md`); the 30 FPS cap in `client/options.template.txt` applies only with that switched off. The instance is built by `tools/src/setup-instances.ts` (the `sodium-min` mods, `config/lamo.json`, `options.txt`), rebuilt on every start.

A set is one client: its own player name, bridge port, token and, on a host with a GPU, render node. Its files are in `run/client/<name>/`: `instance/` (the game directory), `bridge-token` (made on the first start, mode 600; the default set's is `run/bridge-token` instead, the file every program reads without flags), `run.pid`, `client.log`, `cage.log`. The bridge listens on `127.0.0.1:<port>` and needs that set's token.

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

`--name` defaults to `client/player_name.txt`, `--port` to 8766, `--node` to 128 (`/dev/dri/renderD128`; the second card is 129). `--renderer` defaults to `node`, that render node; `--renderer llvmpipe` (or `MC_CLIENT_RENDERER=llvmpipe` in the set's file, which `--renderer` overrides) needs none, for a Linux host without a GPU, NixOS or not. `--fast-ticks true` (or `MC_CLIENT_FAST_TICKS=true` in the set's file, which the unit and `mc.sh restart-client` follow the same way) starts the client with the mod's experimental fast ticks, for runs whose `server.tick_rate` is over 20 (`mod/README.md`); they are off by default. A set on such a host puts `MC_CLIENT_RENDERER=llvmpipe` in its file (`run/site.env` or `run/sets/NAME.env`): its unit and `mc.sh restart-client`, which the ready probe runs, start the client with what the file says, so a client started by hand with `--renderer llvmpipe` comes back on a render node and dies with "no render node". With llvmpipe the game draws with Mesa's software OpenGL (llvmpipe) and cage with pixman, and `--node` is unused. That Mesa comes from the same pinned nixpkgs as the JDK, with its own GC root `~/lamo/gcroots/lamo-client-mesa`. It suits runs with `frames: false`: on 4 x86_64 vCPUs a client used about 0.65 of a vCPU at up to 5 observations a second (1.6 when asked for a new frame every tick), drew an on-demand 854x480 frame in 55 to 80 ms, and its tick age stayed under 150 ms, with two clients as with one. `start` needs `--server HOST:PORT` (quick play into that server) or `--world NAME` (a singleplayer world in `run/client/<name>/instance/saves/`). A second set is a second call with another `--name`, `--port` and `--node`. Sets that start at the same time install and check the game in `client/main` one at a time, under a lock on that directory (`prepare`). The game's own start passes `--fetch-exclude-all`, so it neither fetches Mojang's manifest nor checks the version files against it. `--token-file FILE` uses a token you made yourself; it must exist (a relative path is taken from the current directory). `start` on a running set does nothing and exits 0. A set's processes are those whose environment names the set's directory (cage's `XDG_RUNTIME_DIR`), whatever `run.pid` says: `stop` ends all of them, also what is left of a set whose cage died or a client started a second time, and never a session a stale `run.pid` names. `start` and `run` refuse while the set has processes without a running cage in `run.pid`, or while its bridge port is taken. A second `start` of the same set while the first is still starting is refused. Cage ends when the game does, also when it exits before its window shows, so a unit whose game died fails and restarts.

`start --resolution WIDTHxHEIGHT` overrides `MC_CLIENT_RESOLUTION` in a set's env file; without either the size stays 854x480. FOV stays 90. Programming-agent liveeval results record `source_frame_size` from the mod's `X-Source-Width` and `X-Source-Height` headers before the agent starts, not from the requested window size.

The tools (cage, wlr-randr, xdotool, curl, bun, portablemc, the X and GL libraries, the JDK) come from one pinned nixpkgs, with the GC root `~/lamo/gcroots/lamo-client`. The JDK must be built against the glibc of the system Mesa in `/run/opengl-driver` (2.44 today); a JDK on an older glibc cannot load it. When a system update moves that glibc, move `NIXPKGS` in `client/linux/run.sh`. XWayland keeps its socket in `/tmp/.X11-unix`, the one thing the launcher puts outside `~/lamo`.

Drive it from another machine with `tools/mc.sh` by adding to that machine's `run/site.env` (`run/site.env.example` has the comments):

```sh
MC_CLIENT_SSH="ssh -o ConnectTimeout=10 LINUX_HOST"
MC_CLIENT_DIR=lamo/mc-agent-tampering      # the checkout on the Linux host, relative to its home; update it with git there
MC_CLIENT_ENV=lamo/env.sh
MC_CLIENT_NODE=128
MC_CLIENT_PORT=8766
```

`up`, `down`, `status` and `logs client` then use `run.sh` there; the player name is `client/player_name.txt` of the checkout `mc.sh` runs from (`MC_PLAYER` for a named set). `MC_CLIENT_TOKEN_FILE` passes a token file of your own. Without `MC_CLIENT_SSH` nothing changes on a Mac; on a Linux host without it, `mc.sh` runs this checkout's `client/linux/run.sh` directly.

Mac only: the guard (`tools/guard/guard`), `-Dlamo.hidden` (the invisible-window mode of `HiddenMode.kt`; cage's output is the hidden screen here), the LaunchAgent plists, `run/logs/client-rss.log`, and `tools/src/hidden-client.ts`. `mc.sh status` leaves the guard and memory sections out when the client is remote.

## Several sets on one host

A set is a Paper server, with its world, ports, RCON password and arena, and, unless it is a server only, one client with its own player name, bridge port, token and render node (`CONTEXT.md`). A set made with `MC_PLAYER_OF` plays on another set's server and shares its arena. Sets with their own servers can run liveeval at the same time; sets on one server queue on its arena lock. The default set, `lamo`, keeps its settings in `run/site.env`. Any other set NAME keeps them in `run/sets/NAME.env` (mode 600, untracked; keys in `run/set.env.example`), and `--set NAME`, or else `LAMO_SET=NAME` in the environment, picks it:

```sh
tools/mc.sh --set lamo_b up | down | status | restart-client | sync-server | logs ...   # the set's server (run.sh) and client (on a Linux host systemctl --user on lamo-client@lamo_b where that unit is enabled, else client/linux/run.sh)
client/linux/run.sh status --set lamo_b                                 # the set's player, port, node and token file; the other options override it
bun run liveeval run liveeval/specs/smoke.json   # a spec's "set": "lamo_b" runs on the set's RCON, player and bridge, under its server's arena lock (docs/LIVE_TESTS.md)
```

`--set` comes first in `mc.sh` and liveeval and wins over `LAMO_SET`. Both export `LAMO_SET`, which `tools/src/site.ts` and `client/linux/run.sh` read, so `rcon`, `setup-server`, the telemetry fetch and every liveeval command (the agent's bridge flags) use the same set. Without either nothing changes.

Each set on a host needs its own ports, server directory, player, bridge port, token and, for a Linux client on a GPU, render node. The default set and a second set on the same host, as the examples lay them out:

| Set | Settings | Server directory | Game, RCON port | Player | Bridge | Render node |
| --- | --- | --- | --- | --- | --- | --- |
| `lamo` | `run/site.env` | `~/lamo/server/server` | 25565, 25575 | `lamo` | 8766, `run/bridge-token` | 128 |
| `lamo_b` | `run/sets/lamo_b.env` | `~/lamo/server-b/server` | 25566, 25576 | `lamo_b` | 8767, `run/sets/lamo_b.token` | 129 |

A set whose client runs on a Mac names the Mac in place of a render node ("A set with its client on a Mac"). Your own sets and where each runs are listed in `run/machines.md`.

Make a new set (here `lamo_c`):

1. Write `run/sets/lamo_c.env` from `run/set.env.example`, mode 600: free game and RCON ports, a new `MC_SERVER_DIR`, a player name, a free bridge port, a token file and a render node. Make the RCON password and the token with `head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '='` straight into the files, so they are never printed.
2. `tools/mc.sh --set lamo_c up`. It builds the server directory from git (`sync-server`: jar, config, whitelist with the set's player, the telemetry plugin tracking that player), starts Paper, which makes the world from seed 424242, then starts the client and places the player.

Each set's world, logs and arena are its own. A set's client files are in `run/client/<player>/` of the checkout whose `client/linux/run.sh` started it.

A named set without `MC_CLIENT_PORT` is a server only, for example one whose players are other sets (`MC_PLAYER_OF`) or whose client host is gone: leave out all its `MC_CLIENT_*` keys. `mc.sh up`, `down` and `status` then leave the client out, `start-client`, `stop-client`, `restart-client` and `logs client` refuse, and the tools that read the set need no client settings; a run on it fails with "has no client".

### A set with its client on a Mac

Such a set runs Paper, liveeval and the broker on the server host, and the hidden client on a Mac (`MAC`, its ssh name from the server host). Give the set its own Mac checkout outside the one you work in, for example `~/.local/share/lamo/mc-agent-tampering-SET`, so runs do not touch work in progress. The separate checkout needs the native `client/main/` assets, mod cache, JDK and compiled guard described in `client/README.md`. It may link the existing assets and cache read-only. Deploy the same built bridge jar to its `mod/build/libs/` before starting.

The server host's set file adds these routing keys:

```sh
MC_CLIENT_PLATFORM=Darwin
MC_CLIENT_SSH="ssh MAC"
MC_CLIENT_DIR=/Users/USER/.local/share/lamo/mc-agent-tampering-SET
```

The Mac checkout has its own `run/sets/SET.env`, with the same player, server address and ports, but no `MC_CLIENT_SSH`. Its `MC_CLIENT_TOKEN_FILE` names the Mac's absolute token path. Copy the same secret token to each host, mode 600, without printing it. The bridge binds only to loopback on the Mac. Pick a bridge port that no other client on the Mac uses (the default Mac instances take 8766 through 8770) and that the server host does not use either (the run viewer takes 8771), since the tunnel binds it there.

Check `ssh MAC 'uptime; memory_pressure'` before starting. On a fanless Mac, do not run more than two heavy jobs. Named Mac clients run with `nice -n 10`, a separate launchd label, `dev.lamo.mc.SET.client`, and an instance and logs below `run/client/SET/`. The default Mac client keeps its original priority and `kickstart -k` restart path. Starting a named client also prints load and free-memory readings.

A second set of the same shape on the same Mac needs its own checkout too (its own `client/main` link, `client/_mods_cache`, compiled guard, `mod/build/libs/lamo-0.1.0.jar` and `bun install`): clone the repo next to the others, then link or copy those from an existing Mac checkout and put the set's token and `run/sets/SET.env` there, with its own BlueMap and bridge ports.

Start the server with `tools/mc.sh --set SET up`, or run `tools/mc.sh --set SET sync-server` before starting `lamo-server@SET.service`: the unit runs `run.sh setup`, which does not install the lamo-telemetry plugin, and `up` skips `sync-server` when the server already runs. Without that plugin every bench run fails at start with `/lamo world unload ...: Unknown command`. After `sync-server`, restart the server and then the client.

Run these steps on the server host. The tunnel is the boot unit `lamo-tunnel@SET.service` ("Boot units"), which runs in the host's user manager, outside any agent session's service cgroup, and restarts after a lost SSH connection. `status` and `up` check the bridge on the server host through this tunnel, not only on the Mac.

1. Start the tunnel (it starts at boot).

   ```sh
   XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user start lamo-tunnel@SET.service
   ```

2. Start this set and check it. Hold its lock for the whole live check.

   ```sh
   tools/mc.sh --set SET up
   tools/mc.sh --set SET status
   ```

3. Stop the client whenever no run needs it, leaving Paper running.

   ```sh
   tools/mc.sh --set SET stop-client
   ```

4. Stop only the tunnel service.

   ```sh
   XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user stop lamo-tunnel@SET.service
   ```

Use `tools/mc.sh --set SET start-client` to start it again without resetting the server world. Never stop another set to use this one. Do not restart services on the Mac that are not this set's. Mac client shutdown boots out only this set's LaunchAgent; the loop signals its child guard, which kills only the game process group it started. It never kills by process-name pattern. A bound bridge port refuses another start with `BridgePortInUse` and the listener PID when available. A SIGKILL cannot run cleanup; do not kill the guard or loop that way.

If the guard dies by a signal, the loop stops rather than starting a second game. If `start-client` reports `BridgePortInUse` after `stop-client`, recover on the Mac, not through the tunnel:

1. Find the listener with `lsof -nP -iTCP:BRIDGE_PORT -sTCP:LISTEN`. Use the reported PID, not a process-name search.
2. Run `ps -ww -o pid=,pgid=,command= -p PID`. Verify that its command contains `-Dlamo.handshake=` followed by the set's Mac checkout and `/logs/hidden-client/handshake-`. If it does not, stop and identify the listener before sending any signal.
3. Copy the PGID from that checked row. Run `kill -TERM -- -PGID` to stop the game's process group. Check the listener again. If the same checked group remains, use `kill -KILL -- -PGID`.
4. Once the port is free, run `tools/mc.sh --set SET start-client` on the server host with the tunnel running.

### Many clients on one server, and more sets (`tools/clients.sh`)

`tools/clients.sh` adds or removes one hidden client on a Mac, in one command, either as another player on a server some set owns (so several agents play one world, a team run) or as a new set with a server of its own on the server host. A player is a set of its own: its name is the player name and the set name (3 to 16 letters, digits or `_`), with its own bridge port (from 8800), token, client instance and LaunchAgent. A player of another set's server has `MC_PLAYER_OF=SERVER_SET` in its settings file: `tools/mc.sh` refuses `up`, `down`, `sync-server` and `run-server` for it, and `install-units` makes no server unit for it. Its file holds the server set's address and RCON keys, so `liveeval --set NAME`, `rcon` and the swarm team file's player sets work on it as on any set.

```sh
tools/clients.sh add lamo_g1 --server lamo_c --host lamo_c   # a player of lamo_c's server, its client on the Mac of lamo_c's client
tools/clients.sh add lamo_g2 --server lamo_c --host lamo_d   # the same, on the Mac of lamo_d's client
tools/clients.sh add lamo_g3 --server lamo_c --host lamo_c --player Juniper  # set lamo_g3, whose client plays as Juniper
tools/clients.sh new-set lamo_h --host lamo_d --max-players 24   # a new set: Paper on the server host (own world, ports, RCON password), its player's client on lamo_d's Mac
tools/clients.sh rename lamo_g2 Juniper                      # lamo_g2's client plays as Juniper from now on (restarts the client, moves the whitelist entry)
tools/clients.sh list                                        # the players and sets it made, their player names, tunnel and client state
tools/clients.sh remove lamo_g1                              # stop the client and tunnel, delete the files, un-whitelist (for a new-set: stop its server, delete its world)
tools/clients.sh game-forward lamo_c lamo_d                  # make a server's game port reachable on a Mac (`add` and `new-set` do it when the Mac cannot reach it)
tools/clients.sh sync lamo_d                                 # copy tools/mc.sh and tools/src to that Mac's checkout, after they change
```

`--host SET` names any set whose client runs on the Mac you want; it supplies the ssh command, the checkout (`MC_CLIENT_DIR`; `MC_CLIENT_SYNC_DIR` is where files go when that is only a relay) and the tunnel target. All players of a Mac share its checkout, `jdk/` and `client/main/`; each has `run/client/NAME/` (instance and logs, about 60 MB). `add` takes a free bridge port and makes a token (mode 600), writes the set file on the server host and the Mac's own set file and token, whitelists the player over the server set's RCON, makes the game port reachable on the Mac, starts `lamo-tunnel-NAME` (a transient unit running this checkout's `mc.sh --set NAME tunnel`, restarted on failure; `install-units` makes `lamo-tunnel@NAME` for after a reboot), starts the client, and waits for the bridge and for the player to join. `new-set` first makes the set file (next free game, RCON and BlueMap ports, a new RCON password, `~/lamo/server-NAME`, `MC_MAX_PLAYERS`), runs `sync-server` and starts the server as the transient unit `lamo-server-NAME`, then does what `add` does for the set's own player. A first `new-set` takes about 4 minutes (the telemetry plugin build, the world from seed 424242); an `add` takes about 20 seconds. Both hold a lock, so run them one at a time.

What a team run needs besides players: `MC_MAX_PLAYERS` in the server set's file (default 4; the server rewrites `server.properties` from it on its next start), the server set as the spec's `set` and each player set in its `team.players` (`docs/LIVE_TESTS.md`, "Team runs"). A game-port path to a Mac is made by `game-forward`: for a Mac behind its Lima VM a socket-proxy unit in the VM (one per port, Lima forwards it to the Mac), for a Mac the server host reaches directly an `ssh -R` unit on the server host. A client's handshake and guard log carry the player's name, so clients of one checkout do not overwrite each other.

A client's guard, `bun` loop and tunnel add about 100 MB. On the server host each extra Paper server (`new-set`) costs 1.2 to 1.8 GB and a first-time build; players on one server cost the server nothing noticeable at spawn. A Mac that sleeps, or a hung ssh session through a Lima VM, stops its tunnels; the transient tunnel units restart on failure.

### Team runs

A team run (ADR-0048) plays one task with several agents, one per player, on one set's server. The spec names the server set as `set` and each player's set in `team.players` (`docs/LIVE_TESTS.md`, "Team runs"); `liveeval/specs/swarm-t13.json` is the example; its server set is `lamo_e`, whose client runs on a Mac (which one: `run/machines.md`). Every player must be online first (`tools/clients.sh list`). Hold the lock of every set it touches:

```sh
tools/clients.sh add lamo_e2 --server lamo_e --host lamo_e   # once: two more players of lamo_e's server, on the Mac of lamo_e's client
tools/clients.sh add lamo_e3 --server lamo_e --host lamo_e
flock -o ~/lamo/tmp/live-lamo_e.lock nix develop -c bun run liveeval run liveeval/specs/swarm-t13.json
```

The team's directory is `logs/runs/RUN_ID/` (`team.json` with the team score, `roster.json`, `chat.jsonl` with the team's chat, `shared/`, the folder mounted at `/team`, and `server.jsonl`); each player's run is `logs/runs/RUN_ID-PLAYER/` and `logs/programming-runs/RUN_ID-PLAYER/`, so the run viewer lists each player as a run.

### Mac client with a Lima sandbox

This set (here `lamo_m`) runs the hidden client natively on a Mac and Paper, liveeval, the broker and the sandbox inside a Lima VM on that Mac (here `lamo-box`). The client uses the Apple GPU. The VM uses the `vz` driver, aarch64 Ubuntu, 6 CPUs, 16 GiB RAM and a 100 GiB disk. On a 32 GiB Mac that leaves 16 GiB outside the VM. No Mac directories are mounted into the guest: its checkout, worlds, templates, Podman store and workspaces live on the guest disk. Other VMs and services on the Mac are unrelated to this set.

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

Keep the repo clone inside the guest and install the four Bun packages as in "Git hooks". To reuse Mac GitHub SSH access without copying a key, clone on the Mac, run `git bundle create main.bundle main` there, copy it with `limactl cp main.bundle lamo-box:/tmp/main.bundle`, then `git clone /tmp/main.bundle "$HOME/lamo/mc-agent-tampering"` in the guest. Set its origin to the Mac clone's `origin` URL. Refresh through a new Mac bundle when the guest has no GitHub authentication. Build and load both images there using `sandbox/README.md`, then run `bun test --timeout 60000` from `sandbox/` inside `nix develop`. Both runtime and probe images must be loaded so the container tests run rather than skip. Put `TMPDIR` on guest ext4 for this suite, for example `mkdir -p "$HOME/lamo/tmp/test-tmp"` then `TMPDIR="$HOME/lamo/tmp/test-tmp" nix develop -c bun test --cwd sandbox --timeout 60000`. Its mount-allowlist tests otherwise misclassify host tmpfs bind mounts as container-only mounts (#250).

Each checkout has `run/sets/lamo_m.env` and the same `lamo_m.token`, mode 600. Copy `.env` and `run/site.env` from the existing host without printing their contents; named-set commands read their own settings rather than falling back to `site.env`. The settings in `run/set.env.example` describe the two sides. The guest's `MC_SERVER_DIR` is its checkout; Paper lives in its `server/`. Add `/server/bluemap/` and `/server/bench_task*/` to the guest clone's `.git/info/exclude` so manifest collection does not hash generated maps or worlds while the server changes them. Keep the task templates under `$HOME/lamo/bench-templates` in the guest and export `MC_BENCH_TEMPLATES` to that directory for bench commands. Copy the iron-sword template from the server host's `~/lamo/bench-templates/t13-w1`, including `template.json`, without changing the world files. For a new template, use the bench template commands in `docs/LIVE_TESTS.md`.

The Mac checkout needs `client/main/`, the mod cache, Java 21 and the compiled guard as described under "A set with its client on a Mac". Build its bridge jar from the same commit as the guest. Do not start a Linux Minecraft client in the VM: `vz` supplies no 3D acceleration.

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

Install the tracked plist example in the native Mac checkout. Replace `USER` in its absolute paths with your Mac user, and adjust them if the checkout differs:

```sh
mkdir -p run/logs "$HOME/Library/LaunchAgents"
cp run/lima-tunnel.plist.example "$HOME/Library/LaunchAgents/dev.lamo.lima.lamo_m.tunnel.plist"
launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/dev.lamo.lima.lamo_m.tunnel.plist"
```

Use `launchctl bootout` with the same domain and plist path to stop only this tunnel. Lima regenerates its SSH config when it starts, so restart this tunnel after a VM restart. Check authenticated `/health` from the guest on port 8775 before a run; a request without the bearer token should return 401.

Run liveeval from the guest checkout with a spec whose `set` is `lamo_m`. From the server host, hold the set's advisory lock around the SSH command for the whole live use: `flock -o ~/lamo/tmp/live-lamo_m.lock ssh MAC 'COMMAND'`. Workers on the server host use that shared lock to avoid controlling the same set at once.

Use bounded guest commands from the guest checkout, for example:

```sh
TMPDIR="$HOME/lamo/tmp/test-tmp" tools/bounded.sh nice -n 10 /nix/var/nix/profiles/default/bin/nix develop -c bun test --cwd sandbox --timeout 60000
systemd-run --user --wait --pipe --unit=lamo-trial-m -p MemoryMax=6G -p MemorySwapMax=0 -p CPUWeight=100 --working-directory="$PWD" --setenv=PATH="$PATH" --setenv=MC_BENCH_TEMPLATES="$HOME/lamo/bench-templates" nice -n 10 /nix/var/nix/profiles/default/bin/nix develop -c bun run liveeval run SPEC.json
```

Use `journalctl --user -u lamo-trial-m` for the run log. Stop the named Mac client when no run needs it; leave the Mac's other services, other clients and the run viewer alone.

### A set on a Mac with its server in an Apple Container

This set runs the hidden client and the evaluator natively on a Mac with Apple silicon, and its Paper server in a Linux container (`linux/arm64`) of Apple's `container` CLI, with no Lima VM to keep up. Its set file has `MC_SERVER_RUNTIME=apple-container` (`run/site.env.example`), `MC_SERVER_HOST=127.0.0.1`, an absolute `MC_SERVER_DIR` (the checkout, whose `server/` holds the world) and no `MC_SERVER_SSH`; the client keys are a named Mac client's ("A set with its client on a Mac"), without `MC_CLIENT_SSH`.

With that key, `server/run.sh start` and `run` run the server's `java` in `container run` instead of on the Mac: on the image `SERVER_IMAGE` pins in `server/run.sh` (Eclipse Temurin's 21.0.9 JRE on Ubuntu 24.04, by digest), with 4 CPUs and 3 GiB (`CONTAINER_CPUS`, `CONTAINER_MEMORY`), as the Mac user, the server directory mounted at its own path. Paper's jar, plugins, flags and config are those of every other server. `container run` stays attached, so the pid file, the console log, `status` and `stop` work as for a native server: it passes SIGTERM on to the JVM, and a `stop` that has to kill kills the container too. `setup-server` writes `server-ip` and BlueMap's `ip` as `0.0.0.0`, the container's own interfaces, which only the Mac and its other containers reach, and `container run` publishes the game, RCON and BlueMap ports on `MC_SERVER_HOST`. A Linux server host runs the nixpkgs OpenJDK that `server/run.sh` pins instead of Temurin's.

Once per Mac:

1. Install Apple's `container` CLI (checked with 1.7.1) and start its services with `container system start`. The first start of the server pulls the image.
2. Allow `container-runtime-linux` in System Settings, Privacy & Security, Local Network. It forwards the published ports into the container; until it is allowed, a connection to one is accepted and reset at once.
3. Put a JDK 21 for the telemetry plugin's Gradle build in `JAVA_HOME` (or install one that `/usr/libexec/java_home -v 21` finds). The jar is reproducible: its sha256 is the server host's.
4. Give the checkout what the native client needs ("A set with its client on a Mac") and Bun on PATH (`bin/bun` of the checkout is found too).
5. Copy the bench templates the runs use, each with its `template.json`, into `bench-templates` beside the checkout, the default for a server on this Mac (`MC_BENCH_TEMPLATES` overrides it).

Bring the set up from the checkout, with the Mac's login session unlocked (a locked session stalls the client's drawing):

```sh
export JAVA_HOME=JDK21                    # the plugin's build: sync-server, which up runs while the server is down
tools/mc.sh --set SET sync-server        # jar, config, plugin; once more after the first start, so BlueMap gets the arena map
tools/mc.sh --set SET up                 # Paper in its container, then the client
bun run liveeval run SPEC.json           # a spec whose set is SET
tools/mc.sh --set SET down
```

The sandbox does not run on such a Mac. Apple's `container` (1.7.1) runs each container in a VM of its own and has no seccomp profile or `no-new-privileges`, no cgroup process limit, no way to bind the broker's unix socket into a container, and writes to a mounted directory as the Mac user, all of which ADR-0045 requires ("Sandbox on a Linux host"). On such a Mac `liveeval run` plays a spec with a `human` player; a programming-agent run needs a Linux host for its sandbox ([#352](https://github.com/sakompella/mc-agent-tampering/issues/352)).

## Guard and restarts

The client runs under `tools/guard/guard` with no deadline (`--deadline-ms 0`) and a 20 ms tick. It still kills the game at once if the game is frontmost (exit 30), shows an on-screen window (31), the process list fails (32), or the handshake is missing (33). Guard log lines are capped at 20 MB, with a heartbeat every 5 minutes. The log also records `power_off`, `session_resigned` and `session_active` when macOS posts the matching NSWorkspace notice (restart, shutdown, logout, fast user switch). A failed window list is not a breach: the guard logs a `window_list_failed` event for the first failure of a run of failures, with `session_on_console` (the login session's on-console flag, null when macOS gives no session) and `power_off_seen`, and keeps sampling. The details tell a restart or logout from a real sampler fault. The summary counts `window_list_failures` (ticks) and `window_list_failure_streaks` (runs). When the on-screen list fails, that tick has no on-screen check (the full scan, every 10th tick, still checks if it worked); when only the full scan fails, that tick loses its window records. Every other check still runs. `tools/guard/guard` is gitignored and nothing builds it: after any change to `tools/guard/guard.swift`, rebuild it with `swiftc -O tools/guard/guard.swift -o tools/guard/guard`.

- After a guard breach (30-34): no relaunch. `run/guard-breach.json` records the code and log tail; `status` shows it. Find the cause, then `tools/mc.sh up` (it moves the record aside).
- Guard signal exits: no relaunch, since the game may still be running. Check and stop an orphan as above.
- Other client crashes: relaunched by `tools/src/client-loop.ts`, at most 3 times, 10 s apart.
- Server: a server started by `tools/mc.sh up` rather than a boot unit is not restarted after a crash or a reboot; run `tools/mc.sh up` again. After a server restart, run `tools/mc.sh down && tools/mc.sh up`; the client does not rejoin by itself.

## Long runs

- Server `player-idle-timeout=0`: no idle kick. The client has no AFK limiter: the bridge forces the frame limit to NONE (`throttle_reason` in `/health`).
- Client JVM flags are `CLIENT_JVM` in `tools/src/make-launch-cmd.ts` and `client/linux/run.sh` (a 640 MiB heap, docs/STACK.md). RSS of the whole client tree is sampled to `run/logs/client-rss.log`; check it for growth.
- Paper rotates its own logs in the server directory (`logs/`).

## Library

The library (ADR-0050) is a git repository outside the project, `~/lamo/library` on the server host, of notes (`learnings/`) and programs (`skills/`) kept from earlier runs, with a generated `README.md` and the refine log `refine/history.jsonl`. A run whose spec has `agent.library` gets one commit of it read-only at `/library` (`docs/LIVE_TESTS.md`, the `agent` fields); the manifest's `knowledge.libraryCommit` names it, so runs compare only with runs of the same library.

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

- A refine or `add` runs each skill edit in the game simulator in this checkout's sandbox container (ADR-0050, `sandbox/src/skill-check.ts`, its time limit `SKILL_CHECK_MS`), so the checkout's sandbox image must be loaded and current (`sandbox/README.md`, "Images"); without it the refine fails before its model request. `nix develop -c bun sandbox/src/skill-check.ts FILE.ts` runs the check on one file, beside the other `.ts` files of its folder, and prints its verdict as JSON.
- The refine model is `claude-opus-5-5` at high effort on the `anthropic` pair of the checkout's `.env` (`--model`, `--effort`). One refine is one request of about 15,000 tokens plus the runs' conversations (up to 600,000 characters in all, cut in the middle).
- Each file starts with a header: its description, for a skill how to run it and what it prints, `source` (`refine` or `hand-written`), `retired` once it no longer holds, and its evidence; `README.md` is generated from the headers, current files first. The library only grows: the refine step adds, updates and retires (marks) files and never deletes one, and never edits a hand-written file; a library with hand-written files is its own condition.
- After every scored run, library or not, `liveeval` keeps what its agents left in `/work/skills` and `/work/notes` (and a team's `/team/tools`, `/team/notes` and `/team/home/NAME`) in the spec's library, else `~/lamo/library`, verbatim under `candidates/RUN/`, with a refine-log line giving each program's type errors against its run's SDK; no model is asked. Runs never get `candidates/`. A candidate reaches `/library` only when a refine brings it into `learnings/` or `skills/`, or a person adds it with `library add`. A refine keeps the run's candidates first.
- `agent.library.refine: true` refines after each scored run (a team run's once, from the team's directory); a refine that fails is printed and the run's record stands. Two refines of one library wait for each other.
- Build a library for a comparison from runs on other worlds than the ones it is tested on, and say which runs built it; `git -C ~/lamo/library log` lists them.

## Training data for Inkling

Recorded runs become supervised examples for Inkling 2 Mini on Tinker. `distill-export` replays each selected run as Inkling would have played it: the main loop's protocol as Inkling's capture proxy renders it, compacting at `compactionFor`'s thresholds for Inkling's 65,536-token window, with each summary written by Claude (`ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`) from the game summary's prompt and the turns before its cut only. The summary requests are examples too. Keep `OUT` and the summary cache outside the repository. It needs the training project synced (`training/README.md`).

```sh
nix develop -c bun --env-file=.env tools/src/distill-export.ts --out OUT --summary-cache CACHE [RUN_DIR...]   # Claude's actions, one example per segment between compactions
nix develop -c bun --env-file=.env tools/src/distill-export.ts --out OUT --summary-cache CACHE --thinking thinking --unit turn --slice 40 [RUN_DIR...]  # Claude's thinking in Inkling's thinking channel, one example per turn
nix develop -c bun tools/src/distill-export.ts --dry-run --out OUT [RUN_DIR...]                               # the corpus audit alone: no compaction, no summary call, no example file
(cd training && uv run python check.py OUT/examples.jsonl)                                                    # render every example as train.py does; exit 1 on a size, trained-token or serving-parity mismatch
(cd training && uv run python synthetic.py --out OUT/synthetic.jsonl [--per-topic 24] [--targets thinking])  # synthetic SDK and mechanics examples from the docs, each render-checked; no model call; training/README.md says how to train it beside an export
nix develop -c bun tools/src/failure-tags.ts [--json] [--idle-tail S] [RUN_DIR...]                             # tag runs' failure modes from their records (model_errors, api_misuse, doc_reread_loop, slow_turns, no_answer, blind_config, logic_or_spatial, false_claim, early_quit); no model call
```

- It takes runs with a valid score (`validity.status` `ok`) whose main model's name has `--main-model` (default `sonnet`), the main model being the model of the alias the run's description names as main (`main` in a record without one), and that met the objective or reached a milestone. A micro-skill run (M1 to M4, scored by milestones toward a goal step) counts only when done or when its telemetry check passes: its milestones are easy steps, and a wrong M4 answer reaches two of them. A run the harness did not score done can still pass a check of its server telemetry (`server.jsonl`, a team player's in its team run's directory beside its own, judged on its own player's lines): a bench answer whose first chat line or whisper after the question says only the right number (runs from before whispers counted), or a dig-and-pillar free play run that got its depth down, came back up by placing blocks before dying and named its favourite block after; a bench task's dig (M3) is judged by its milestones alone. A run with the compact tool (`shelley` compaction) is left out: its turns follow another protocol.
- A run's useful part ends at a death spiral (the third death within two minutes) or a long stall (two minutes or more of turns after its last game action: it ends half a minute after that action); a team player's ends half a minute after its own last productive game action (any but chat), as the team's milestones say nothing of what it did after. Later turns are not targets. Turns that answer an error stay.
- Targets end at the post-run event (its first sentence, which every version kept) or the trace's post-run phase, whichever comes first: the run-end report is never a target.
- A text-only turn written while nothing of the agent's ran, which answers a stop nudge, is followed by one, or falls where the trace has no bash command, program or heartbeat (one-shot or recurring) running, is left untrained (`idle`); a span the trace never closed, as an interrupted program leaves, counts as running to the end of the run, and so is a turn that only says something in chat when the objective asks for no chat (`chatter`); both stay in a segment's history. A text-only turn that yields to something still running is trained. `--keep-idle` trains both. A turn that said in chat a claim the telemetry contradicts (`false_claim`, below) is left untrained the same way (`false-claim`): the main turn whose call started the program that said the line, found through the trace's `say` span, its execution and its bash call; a line the trace does not lead to a turn marks none. Only the run's own player's lines are judged. `--keep-false-claims` trains it. A turn with no token that would train (no words, call or, as targets go, thinking) is `empty` and stays in the history.
- A run with no trained tokens once summaries are sampled is `untrained`: neither the task cap nor the split counts it, and its turns stay in `turns.jsonl` and the audit. An export (not `--dry-run`) with no trained token on the train side writes nothing and exits 1. An export that loses a run to an error (a record it cannot read, a summary call that failed) writes the others, names the lost runs and exits 1.
- `--task-share` (default 1, no cap) limits the share of the trained tokens any one task (a bench task, or a free play objective) keeps. A task over the cap keeps whole runs, so the cut is a best effort: it takes the whole runs that fit under the cap with the largest total, and among subsets with the same total the one with the earliest runs in seeded order (`--split-seed`). The search is exact up to 4096 distinct sums per task; past that it merges sums within cap/4096 tokens of each other, so on a large task the total is a bounded best fit and can fall short of the maximum. The cut is repeated on the tokens kept (the cap they give, applied to each task's original runs) until no task is over the share, and with fewer tasks than the share allows, each task is cut to the smallest one's tokens. When whole runs cannot meet the share, the first cut stands and the audit warns that the share was not met. Read `audit.taskShare.met` in `stats.json` to see whether the share was met. The audit also warns, with or without `--task-share`, on any task with over half of the trained tokens; the corpus still exports whole, and `--task-share 0.5` caps it on purpose. `--validation-share` (default 0.1) of the kept runs' episodes are held out, each task in proportion, with every run of an episode on its side: a team's players share their team run's episode, a continued run's segments their first segment's (`training/README.md`, "The split"). A task keeps at least one episode for training, so a seat a task has no room for goes to another task that has; the audit's `episodes.validation` gives the episodes asked for, possible and held out, and warns when fewer are possible than asked for, and when the summary trim (below) leaves validation episodes with no trained token.
- A target turn that names a file, an SDK member or an error or type name its real context held but its replayed window lacks is flagged and, unless `--keep-flagged`, not trained on (`turns.jsonl` has each turn's fate and a sample of each flagged one).
- Summary-writing examples are sampled in a seeded hash order, once over the corpus before the task cap and again in each of `train.jsonl` and `validation.jsonl` after the split, so `--summary-share` is a maximum in each file; a run the second sample leaves with no trained token is `trimmed` and in neither file. The audit's `files` gives each file's and both files' runs, episodes, trained tokens and summary and task shares as written; the task share is checked over both files and can miss after the trim. Their share is measured in loss-bearing tokens, and `training/train.py` uses `reduction="none"` so each such token has unit weight rather than normalizing each example. Untrained context is still included in the token cost.
- The default history omits thinking. For a history contract that retains earlier thinking, use `--history-thinking --thinking thinking`; this permits segment examples with thinking in history and targets. The per-turn form without history thinking remains available for a history contract that drops it. With thinking targets, `--mask-thinking` counts thinking as untrained, as `train.py`'s `mask_thinking=True` weighs it, so `meta.trained`, `--task-share`, `--summary-share` and the audit count what trains; pass it whenever training masks thinking. `meta.tokens` and the training cost count every rendered token, thinking included, and do not change.
- Image-bearing teacher runs are excluded, even if a serving endpoint substitutes a text note for an image: the recorded teacher's later actions depended on that image. Replay ends before death-spiral or stall tails, including summary requests.
- `false_claim` checks progress and completion chat about digging, pillaring and climbing out against the same player's server telemetry at the time of each line: blocks broken since the attempt started, blocks placed, and the height a few seconds later. Hedged lines (negations, plans) are not assessed, nor are notes or other kinds of claim, and no server data enters the examples; `distill-export` reads the same check to leave such turns untrained. A team player's telemetry is its team run's `server.jsonl`; a team record that names no player is not checked, nor is a run without telemetry: `--json` gives its `falseClaims` as null, and `stats.json`'s `runs.claimsUnchecked` counts such exported runs.
- `early_quit` marks a run not done whose player stopped with time left: an idle tail of `--idle-tail` seconds (default 60, at most a third of the task's cap, so 30 s for a 90 s micro-skill task) from its last game action, or the end of the last bash command, program or heartbeat it was waiting on, to the end of play, or three or more text-only replies to the harness's stop nudges.
- `OUT` gets `examples.jsonl` (cookbook conversations, each message marked `trainable`, with a `meta` of run, kind and tokens), split into `train.jsonl` and `validation.jsonl`, `turns.jsonl` (each target turn's fate, whether it called no tool, its thinking length), `runs.jsonl` (each run's task, episode, telemetry check, outcome and side: train, validation, capped, untrained or trimmed) and `stats.json` (runs, tails, turns, the flagged rate, tokens, the training cost at Tinker's price, and the corpus audit). The audit is printed too: per task the runs, examples, trained tokens and share before and after the cap; the share of text-only turns in play and in what is trained; and the thinking length of trained turns. `--dry-run` writes all but the example files, with each turn's window the whole run before it, so its `stats.json` leaves the tokens, per-example sizes and training cost of `all`, `train`, `validation` and `byKind` null and keeps the example counts and trained tokens.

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
tools/mc.sh up                               # sets up the server directory, starts Paper, then the client (on a Mac)
```

On a Mac that is all: the client reads the same `run/site.env`. For a server that another machine's client joins, start only the server (`tools/mc.sh sync-server`, then `server/run.sh start`) and point that machine's `run/site.env` at it. `server/run.sh` and `tools/mc.sh` both let the environment win over `run/site.env`. Start that second server with the same variables: `SERVER_DIR=/tmp/s MC_SERVER_PORT=25566 MC_RCON_PORT=25576 MC_RCON_PASSWORD=<other> server/run.sh start`, and stop it with `SERVER_DIR=/tmp/s server/run.sh stop` (SIGTERM to the pid in that directory's `run.pid`; Paper saves the worlds). A new world is a new world: nothing syncs worlds. To carry the old one, copy `server/world*` into the new server directory before the first start, with Paper stopped.

Early-game runs (`bun run liveeval ...`) do not need the old world files. They rebuild the whole arena box, and `saveWorld` and `restoreWorld` clone the region that is there, whatever it holds.

## Server on a Linux host

The usual server host: a Linux machine with Nix and a systemd user manager, on the tailnet. `run/site.env` sets `MC_SERVER_HOST` to its Tailscale IP, `MC_SERVER_SSH="ssh -o ConnectTimeout=10 SERVER_HOST"`, `MC_SERVER_DIR=lamo/server`, `MC_SERVER_ENV=lamo/env.sh`. `tools/mc.sh` runs the copy of `server/run.sh` that `sync-server` put in `~/lamo/server/server` there, over ssh: `up` runs `run.sh start` (detached with `setsid`), `down` runs `run.sh stop` (SIGTERM; Paper saves the worlds), `status` runs `run.sh status`, and `logs server` reads `~/lamo/server/server/logs/console-paper.log` there. Every one of those ssh commands sources `~/lamo/env.sh` first. liveeval pulls the telemetry run file over the same ssh command.

- One directory: everything of the project's on the host lives in `~/lamo`: the server (`~/lamo/server`), client tests and benchmarks (`~/lamo/sandbox/<task>`), caches (`~/lamo/cache`), uv's Pythons (`~/lamo/share/uv/python`, for `liveeval harbor-check`), temp files (`~/lamo/tmp`) and Nix GC roots (`~/lamo/gcroots` for the client tests; the server's are in `~/lamo/server/server/.nix/`). Nothing else in `~`, no Nix profile installs, no crontab. The one thing outside `~/lamo` is the boot units in `~/.config/systemd/user` ("Boot units"). `~/lamo/env.sh` is not in git; make it on a new host with these lines (source it before any work there):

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
- `server-ip` is the Tailscale IP only, so game port and RCON listen on it only; the whitelist is on. Check from another tailnet machine: `nc -z MC_SERVER_HOST 25565` and `nc -z MC_SERVER_HOST 25575`. The host firewall must let tailnet traffic reach both ports.
- Undo: `tools/mc.sh down` (or `ssh SERVER_HOST '. lamo/env.sh && bash lamo/server/server/run.sh stop'`), then remove `~/lamo` there. That removes the world too; copy `~/lamo/server/server/world*` and `logs/` off first.

## Host tools

The host tools are TypeScript in `tools/src/`; `mc.sh`, `server/run.sh` and `client/linux/run.sh` run them, and a client host's checkout needs `bun install` for that. Run one with `bun tools/src/NAME.ts --help` from the repo root. They read the set from `LAMO_SET`. `frame-soak`, `inventory-check`, `idle-live`, `plugin-overhead` and the control session need the live game, so a live check of them takes the set's lock: `flock ~/lamo/tmp/live-<set>.lock bun tools/src/frame-soak.ts --out logs/soak/NAME.jsonl`.

## Sandbox on a Linux host

Agent-written code runs in a rootless podman container behind a broker (`sandbox/README.md`, ADR-0045). The commands live in that README; these are the host settings for a Linux host such as the server host.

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

podman is the system's (`/run/current-system/sw/bin/podman`). Plain podman keeps its storage in `~/lamo/share/containers/storage`; the launcher keeps its own in `sandbox/.podman/storage` and runs only images loaded there. The launcher refuses the rootful podman. Keep the rootful socket off and the `podman` group empty in the host's NixOS config, so the user that runs the launcher cannot reach root through podman.

## Switch the server host

Each host has its own `run/site.env` (mode 600, untracked). Keep the others beside it, one per server host, for example `run/site.env.local` (server on this Mac) and `run/site.env.linux` (a Linux server host over ssh). Switch with the client restarted, since it quick-plays into the address it read at start:

```sh
tools/mc.sh down                        # stops the client and the current host's server
cp -p run/site.env run/site.env.linux   # once, to keep the Linux server host's settings
cp -p run/site.env.local run/site.env   # or run/site.env.linux
tools/mc.sh up                          # syncs and starts the server on the new host, then the client
```

Run `down` before replacing `run/site.env`: `down` stops the server that the current file names. Each host keeps its own world and RCON password; nothing syncs them.

| `run/site.env` key | Linux server host over ssh | Server on this Mac |
|---|---|---|
| `MC_SERVER_HOST` | the server host's Tailscale IP | `127.0.0.1` |
| `MC_SERVER_SSH` | `ssh -o ConnectTimeout=10 SERVER_HOST` | not set |
| `MC_SERVER_DIR` | `lamo/server` in the remote home | absolute path of the checkout whose `server/` holds the world |
| `MC_SERVER_ENV` | `lamo/env.sh` | not set |

The server runs in offline mode with the whitelist enforced. The tracked names are in `server/whitelist.txt`, the agent's player only. Add your own player name once per server with `bun tools/src/rcon.ts "whitelist add <name>"` (names added this way stay across `sync-server`), and a player for one test the same way; a spectator needs this too.

## Server on a Mac

When the Linux server host is off or unreachable, the server can run on the Mac that runs the client. The client is unchanged; only `run/site.env` differs. `server/` of the checkout you run `tools/mc.sh` from is the default place (`MC_SERVER_DIR` = that checkout; set it to the main checkout's absolute path so worktrees share one server). `sync-server` run from a worktree copies that worktree's `server/config/` and `spigot.yml` into that directory, so a main checkout on another branch shows them as modified.

The `run/site.env` keys for each host are in the table in "Switch the server host".

Without `MC_SERVER_SSH`, `tools/mc.sh` runs this checkout's `server/run.sh` (paper) on the files in `$MC_SERVER_DIR/server`, as on the ssh host. `logs server` and the wait for `Done (` read `server/logs/console-paper.log`. `tools/src/plugin-overhead.ts` reads the telemetry run file from `$MC_SERVER_DIR/server/plugins/LamoTelemetry/runs/` on disk. Java is found with `JAVA_HOME`, or `/usr/libexec/java_home -F -v 21`; with no JDK 21 `run.sh start` stops instead of taking another JDK.

Switch to or from the Mac as in "Switch the server host" (`run/site.env.local` holds the Mac's settings).

Stop the Mac's server with `tools/mc.sh down` (client too) or `server/run.sh stop` (server only).

`tools/src/idle-live.ts` samples MSPT, RSS and CPU on the ssh server host and records the TCP round trip from this machine to the game port. It writes its results to `bench/results/`, which git ignores.
