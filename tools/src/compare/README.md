# Comparison harness

Runs the old code and the new code on the same recorded runs and lists every difference, so each stage of the TypeScript rewrite (#169) is proved against the Python it replaces.

```sh
nix develop
bun tools/src/compare/cli.ts viewer --roots logs                      # Python server against the Effect server
bun tools/src/compare/cli.ts readers --roots logs                     # the Python readers of run records against liveeval/src/
bun tools/src/compare/cli.ts play --roots logs                        # the Python tasks, scenes and verifiers against liveeval/src/
bun tools/src/compare/cli.ts viewer --roots logs --new "python3 other/run-viewer/server.py --host 127.0.0.1 --port {port} --runs-root {runs} --evals-root {evals} --decisions {decisions} --summaries-root {summaries} --no-summaries"
```

`--roots` is a logs directory (repeat the flag for more) (`programming-runs/`, `runs/`, `papercuts/` and `run-summaries/` below it). The harness only reads them. It exits 1 when a difference is not listed in `known.json`.

## Stage `viewer`

Starts `--old` (default `python3 run-viewer/server.py`) and `--new` (default `bun run-viewer/src/server/main.ts`) on free ports, each with `--no-summaries`, over the same roots, and asks both the same questions:

- `/api/runs`, `/api/sets`, `/api/papercuts`, `/api/heatmap`, and unknown paths and runs.
- `/api/heatmap` under each task, scene, agent and frame size the old answer offers, a first and a last date, and a bad date.
- For each run: `/api/runs/<id>`, again with its ETag as `If-None-Match`, `/api/runs/<id>/summaries` (the cache only), `/api/papercuts?run=<id>`, and every frame and client frame the run names (compared by SHA-256).
- Each set's BlueMap maps, `arena` and `task`: `settings.json` and the nine low-res tiles around its start position (bytes by SHA-256; a tile both lack must be missing alike). The new server serves them at `/api/sets/<set>/maps/<map>/`. The arena map is compared with the old server's `/api/sets/<set>/map/`. The old server has no task map, so the new answer's status and body are compared with the file in the set's BlueMap directory.
- The papercut decision POST: refused (no Origin, another Origin, not JSON, an unknown report) and accepted, then the papercuts again.

A request that fails (HTTP 500 or no answer on either side; 4xx too, except for the requests that probe refusals and misses) is a difference of its own, `#/unexpected-status`, so servers that fail alike do not pass. So is a run listing shorter than the runs the root holds (`discovery#/runs`). Both can be listed in `known.json`.

The decision log and the summaries' cache are copied per server before it starts, so no server writes to the logs. A run whose manifest has no `endedAt` yet is still being recorded: its `programming-runs/` and `runs/` directories are copied (reflinks where the filesystem has them, else plain copies; sockets and unreadable directories are left out) into a scratch root, with links to everything else, and both servers read that copy. So a live run is compared as it was when the stage started, not skipped. The live stream is not compared.

A command is split on spaces. `{port}`, `{runs}`, `{evals}`, `{decisions}`, `{summaries}` and `{repo}` (the checkout, with a trailing slash) are filled in.

## Stage `readers`

Runs the Python readers of run records, from a `git archive` of the commit before they were deleted (`--python CHECKOUT` takes another checkout), and the TypeScript ones in `liveeval/src/` over the same roots:

- Each `runs/<id>/run.json`: read through the run-record Schema and written back, against the file (`run.json#`), and its trial comparison and task version (`digests#`).
- Each `programming-runs/<id>/` with a trace: the code metrics (`code-metrics#`).
- `history` of the runs directory and of each of its tasks, and `bench report` of every record.
- `export-harbor` of every run directory, plain and with `--include-raw`, compared file by file as text, so `1` against `1.0` is a difference here. The export scrubs the hosts that `--settings` (default this checkout) names in `run/site.env` and `run/sets/`.

A run that both sides refuse is no difference, whatever the error is called.
## Stage `tools`

```sh
bun tools/src/compare/tools.ts [CHECKOUT...]     # this checkout without arguments
```

For the default set and each `run/sets/*.env` of the checkout, runs the Python host tool and the TypeScript one, each in its own scratch checkout. The scratch holds the tracked files of `server/`, `client/` and `tools/`, and links `run/`, the other directories of `client/` (instances, launcher files) and the dependencies, so the real checkout is only read and nothing untracked (a world, caches) is scanned. Only the files a tool writes are hashed.

- `setup-server`: twice each, on the scratch `server/`. Exit code, the line printed and every file of `server/` (path, mode, sha256) must match, the second run's "up to date" included.
- `check-mods`: exit code and output.
- `make-launch-cmd` without an instance (it writes `client/launch_cmd.txt`: exit code, output and that file), and with `sodium-min` and `human` when the checkout holds them, which resolves the selected set's server.

Two runs that both fail agree when their exit codes do. The checkout needs the untracked inputs the tools read (`run/site.env`, `run/sets/`, the instances under `client/`); without them both sides fail alike and little is compared. It exits 1 on any difference. `known.json` is not read by this stage.

## Stage `play`

Runs the Python tasks, scenes and verifiers, from a `git archive` of the `python-draws` tag (`--python CHECKOUT` takes another checkout), and the TypeScript ones in `liveeval/src/` on the bench and scene-family runs the roots hold. Other runs, as free play, have neither a task nor a scene; the tally counts them as skipped, by family.

- The bench tasks as data (`tasks#`): cap, revision, rules and criteria; and the verifier ids of the early-game tasks, the reach task at each stall bound seen and every bench task (`verifier ids#`).
- Each bench run's draw, as Python wrote it, read through the `Draw` Schema and written back (`draw#`); a fixed task's TypeScript draw for that seed (`fixed draw#`), and the commands that set up its rules and its draw at the start (`setup#`). A drawing task's TypeScript draw is not compared: it is drawn by draw-random v1 at the next revision (`liveeval/DRAW_RANDOM.md`).
- Each early-game and cliff-ledge scene seen on a run Python drew the scene of: its commands, digest (against the record's too), problems, ground, target and path length (`scene#`). A run on a scene TypeScript drew (from the family's revision 1, #187; its task version has the revision) has no Python scene: the tally counts it, its milestones are replayed and its reach verifier is not.
- Each run's verifier replayed over the run's polls (`replay#`): a poll every `poll_s` of the run with the position and chat the server telemetry recorded, until a poll ends it. The game's other answers are made up, the same for both sides: what is counted climbs to the goal and past it, an advancement comes at half time, a one-life player dies at three tenths. Each poll's commands, its end and the verifier's fields at the end are compared. A replay that fails on either side stops at the failing poll, which Python is asked too, and is a difference (`replay#/error`, with each side's error name and message) even when both fail alike.

## Reading the output

```
logs: 5792 requests (old answered 200×5600 304×40 404×150), 2 differences (0 listed)
20261026-freeplay  GET /api/runs/:run#/body/moments[3]/at
    old 1792800000000
    new 1792800000001
```

A path is the request, `#`, and where the two answers differ: `/` before a key, `[n]` before an index (`~`, `/` and `[` in a key are written `~0`, `~1`, `~2`). Object key order and, but for the Harbor export, `1` against `1.0` are not differences. Strings that name the servers' own directories are made `<server>`. The tally shows what the old server answered: two servers that both fail agree.

## known.json

A list of `{run, path, reason, issue}`. `run` is a run id or `*`; `path` matches a difference's path or anything below it (`GET /api/runs/:run#/body/moments` covers every moment); `reason` says why the difference is right; `issue` is the number of the issue that decided it. An entry without `path` accepts the whole run: every difference under its id, and the listings (`/api/runs`, `/api/papercuts`, `/api/heatmap`) are compared without its items, which are then one difference per listing (`#/listing`) the entry matches. The harness names entries nothing matched, so they get removed when the difference goes.
