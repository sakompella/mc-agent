# Logs

The user keeps every log, so any decision can be replayed, studied, used to improve the prompt, or used as training data. Nothing deletes a log by itself. `logs/` is gitignored and local.

## One directory per run

`logs/runs/<run-id>/`. The run id is `YYYYMMDD-HHMMSS-<scene>-<label>` in local time; an early-game run's is `YYYYMMDD-HHMMSS-early_game-<seed>-<task>-<label>`. `liveeval` writes the evaluator's files there: `run.json` (the run record, below), `result.json` (the score as a flat row, written from it, `LIVE_TESTS.md`), and for an agent run `ai-config.json` (its model table), `agent.stderr.log`, `client-frames/`, and after a planned kill `reconcile.stderr.log` (`LIVE_TESTS.md`, "Messages and kills mid-run"). The programming agent keeps its own records apart ("Programming agent runs" below).

The controller agent (tag `controller-agent-final`) wrote its files into the same directory, as in the table below (for example `20261010-062301-gold-0-async`). It stamped its own times in UTC (`...Z`), `liveeval` and the old harness in local time. `tools/logs_archive.py` reads both.

| File | Written by | Holds |
|---|---|---|
| `manifest.json` | agent | `status` (`running` while the agent lives, `finished` at the end, nothing else), start and end, outcome, steps, argv, limits, model and request fields, controllers, objective, label, and `context` (scene family, seed and digest from `liveeval`). Once the session is exported it also has `session_export` (below). |
| `steps.jsonl` | agent | One line per decision outcome (`liveeval` reads it): the step, path, control and amount, reason, action and decision ids, the frame's age, latency, usage, timeout, `dropped_stale`, error and `refused`. `refused` is null for an input the bridge applied, and the rejection reason for a reply or action that was refused. A decision that failed, or an action that was superseded, cancelled or whose application is unknown, writes no line. `dropped_stale` is true for a `stale-basis` or `intervening-input` refusal. A log from before `refused` has no such key, and its lines are all applied. |
| `calls.jsonl` | agent | One line per model call, the main model's and the movement and GUI controllers': service, model, latency, stop reason, usage, tool calls, text and thinking summary, and the error. A call on a classifier (instinct on the Decider or Mercury Decide) has `result.answer`: the probability of every choice, the service's `confidence`, the model it says answered and its provider. |
| `timings.jsonl` | agent | One line per timing span: every frame fetch, model request and input post, with its parts and the bridge's own times . |
| `events.jsonl` | agent | Every session event: boot, operator messages, turns, decisions, actions, `say` and `claim`, timers. Plus one `refused` line (`path`, `intent`, `reason`) for each reply or direct action the session did not admit (a hand-back, a failure or a GUI completion whose request is no longer current is refused the same way, with `intent` null), and an `error` line for each agent error. A refusal later, by the input controller or the bridge, is the action's `rejected` outcome on its `action` line. |
| `frames/` | agent | The frames the controllers saw, named `<sha256[:16]>.png`, once per content. |
| `session.sqlite` | agent | The agent's pi-durable store, with the whole conversation. Working state while the run lives. Becomes `session.jsonl` (below). |
| `session.jsonl` | `tools/logs_archive.py` | The store as text, one line per row. |
| `server.jsonl` | `liveeval` | The lamo-telemetry events of the run. Evaluator data only. |
| `positions.jsonl` | `liveeval` | The RCON position samples and the lava entry times. |
| `result.json` | `liveeval` | The full result row. An early-game task run (`LIVE_TESTS.md`, "Early-game tasks") writes a task score instead: `milestones`, `time_to_done_s`, `mind_turns`. It has `server.jsonl` but no `positions.jsonl`, and its run id is `<time>-early_game-<seed>-<task>-<label>`, with the label `human` for a human. |
| `targets.jsonl` | `liveeval session` | An open session only: each gold target shown, with its cells, `placed_wall` and `reached_wall` (`docs/LIVE_TESTS.md` at tag `controller-agent-final`, "Open sessions in the normal world"). Its `positions.jsonl` has no lava column. Both hold coordinates, and the run directory is the agent's own: the agent only writes there and must not read it. |
| `agent.stderr.log` | `liveeval` | What the agent printed to stderr. |
| `client-frames/` | `liveeval` | A programming-agent run only: the client's own screen about once a second while the agent runs, as `<capture ms>.jpg` (source size, JPEG quality 70), and `index.jsonl` with one line per frame kept, oldest first: `at` (the client's capture time, ms since the epoch), `file`, `frame` and `screen` (the bridge's ids), `bytes` and `encode_ms`. Evaluator data: never mounted for the agent, shown in the run viewer. |
| `run.json` | `liveeval` | An early-game task run only: the run record ("The run record" below). |
| `init.txt`, `bot.jsonl`, `script.jsonl`, `agent-<n>.stdout.log`, `agent-<n>.stderr.log`, `bot.out.log` | `liveeval chat` | The chat test only (`docs/LIVE_TESTS.md` at tag `controller-agent-final`, "Chat test"): the opening message, the test bot's events, the script's steps, and the output of each agent process and of the bot. Its `result.json` is the chat result, not a scene score. The run id is `<YYYYMMDD-HHMMSS>-chat`. |

Privileged data (positions, telemetry, the scene) is in the evaluator's files and in the manifest `context`. It never reaches a model request. `calls.jsonl` and `session.jsonl` hold what the models were sent and what they answered, and nothing else.

## Programming agent runs

`sandbox/` writes a run of the programming agent (`agent`) or of one program (`program run`) to `<runs-root>/<run-id>/`, below the `--runs-root` it is given. The run id is `YYYYMMDD-HHMMSS-agent` or `YYYYMMDD-HHMMSS-program`, local time. The run has three parts, each mode 0700, and its layout is `runLayout` in `sandbox/src/runtime.ts`:

| Part | Holds |
|---|---|
| `workspace/` | What the agent's code wrote. The only part mounted into the sandbox (read-write, at `/work`). Its files belong to the container user, a subordinate uid, so read them with `podman unshare`. |
| `control/` | `broker.sock`, `fork.sock`, `runtime.sock`, `host.json` (what `reconcile` finds a dead run's leftovers by; `sandbox/README.md`, "Stop and reconcile") and `trace.jsonl`: one line per span or event (turn, tool call, bash command, execution, model call, game action, observation, event, log, papercut report), each with run, execution, span and parent ids. The directory is never mounted; each sandbox gets only its broker socket. The broker writes the trace. Execution spans record `socket` as `main` or `fork`, and `fork` as the fork id when its claimed parent names a registered fork bash span, otherwise null. |
| `records/` | `manifest.json` (`status` `running`, then `finished` with the end time, outcome and failed cleanup steps, or `interrupted` once `reconcile` settled a run whose runtime died), `sdk/` and `docs/` (the SDK the run used and its generated docs, mounted read-only), `bash/<id>.json` (each bash command's record; its whole log is `workspace/.bash/<id>.log`), `jobs/<job>.json` in runs from before bash, `blobs/<sha256>` (model bodies and program sources), `papercut.jsonl`, `rate-limits.jsonl` (the rate-limit pause's `rate-limit-wait`, `rate-limit-resume` and `rate-limit-give-up` lines, which the evaluator follows; `sandbox/README.md`, "Rate limits"), and `workspace/`, the workspace copied at the end without its symlinks, FIFOs, sockets and devices. An `agent` run adds `session.sqlite`, the main loop's pi-durable store, and `conversation.txt`, its conversation as text. Both stay. |

`run-viewer/` shows these runs, live or replayed. It caches the summaries it has a model write of a run in `logs/run-summaries/<run-id>.json`, outside the run (`run-viewer/README.md`, "Summaries"). The decisions on the runs' papercut reports are `logs/papercuts/decisions.jsonl`, one line per decision, appended by the viewer (`run-viewer/README.md`, "Papercuts") and never inside a run. `tools/logs_archive.py` reads a run's top-level `manifest.json`, so it neither converts nor packs these runs. The evaluator's records of a run go under a separate root named by the same run id, never below the runs root and never mounted (#77). `liveeval` uses `logs/programming-runs/` as the runs root and keeps its own files in `logs/runs/<run-id>/` (`LIVE_TESTS.md`, "The agent").

## The index

`logs/runs/index.jsonl` has one line per run, keyed by `run_id`. It holds times, harness, label, model and thinking, prompt, objective, outcome, steps, scene family and seed, git commit and dirty flag, bytes, a `result` summary (reached, time, lava entries, deaths, latency) once `liveeval` has scored the run, and `archived` once the run is packed. The controller agent appended the line when a run ended, and `liveeval` replaced it with the result on it (`tools/runlog.py`, `reindex`). The old logs are in it too (below). Programming agent runs are not in it.

## The run record

Every early-game run leaves `run.json`: one record in a versioned shape that stays stable as the agent changes, so runs of one task can be compared across versions of the agent (`python -m liveeval history`, `LIVE_TESTS.md`). It is the evaluator's record of the run; `result.json` is written from it, for the readers that take the flat row. The types are in `liveeval/run_record.py`; its sections follow Harbor's trial result, and "Harbor export" below maps them:

| Section | Holds |
|---|---|
| `schema_version`, `backfilled` | `1`. A change a reader of version 1 could misread gets a new number, and the reader refuses numbers it does not know. `backfilled` is true for a record written later from an older run's `result.json`. |
| `outcome` | `scored`, or `failed`: the attempt ended without a score, and `failure` holds the exception's type and message in place of `verifier`, `validity`, `usage` and `recordings`. |
| `task` | `id` (`<scene>/<task>`, as `early_game-3/pickaxe`), scene, objective and cap, and `version`, a short sha256 of the scene digest, the objective and the cap: two runs of one version played the same task. |
| `agent` | Its name (`programming` or `human`), label, command, flags and run directory, and `version`. The version is the first 12 digits of the commit in the agent's manifest, then `-dirty-` and the first 8 of the sha256 of the tracked diff when tracked files differ from it, then `-untracked-` and the first 8 of the sha256 of the untracked files git does not ignore (their paths and contents) when there are any. It is `null` for a human, and for a dirty manifest from before untracked files were hashed, whose code is not known. Then what else sets its runs apart: model aliases, the client's frame size and the manifest's switches. |
| `trial` | Run id, set, host, player, the run directory, and in UTC when the directory was made and when the record was written. |
| `verifier` | `rewards` (`{"done": 1.0}` or `0.0`), and how the run ended, time to done, milestones, deaths, the restored region and whether and when the player left it; for the reach task also `reach`, its distances, falls and stall bound (`LIVE_TESTS.md`, "The reach task"). |
| `interventions` | Only in a run with a plan: each user message or kill the evaluator sent and what it did (`LIVE_TESTS.md`, "Messages and kills mid-run"). |
| `validity` | `status` (`ok`, or `rate-limited`: not a valid score), paused time, the unresumed wait, rate-limited calls and the agent's outcome. |
| `usage` | Cost, tokens and the counts of the trace and records. `null` for a human. |
| `recordings` | The summaries of the server's telemetry and of the client frames. |
| `description` | The trial description: what the attempt was played under, fixed before it started. It is written to `description.json` beside the record, with the task: the evaluator's part before the contestant starts, and again with the agent's part once the agent's manifest is read, which the runtime writes before it first asks anything of the game. An attempt cut short keeps it; the record copies the last one. `set`; `server`, Paper's version and the telemetry plugin's release and jar sha256, as the running server reports them in `/lamo run status`; `client`, the machine it renders on (the host of the set's `MC_CLIENT_SSH`, else the evaluator's), and the Minecraft version, the mod's release and jar sha256, renderer and FOV of the bridge's `/health` and the source frame size; `agent`, from the manifest the runtime writes before the agent acts, read once when it appears: the sandbox image's id (`image_id`, podman's digest of its config), models, main model, tools and those disabled, limits (`resources`), the rate-limit pause policy, switches, `knowledge` (the sha256 of the files the agent's `/work/skills` and `/work/wiki` started with, `null` inside it when no seed was given; a description that predates the field has none, which is unknown) and flags, or `null` for a human, and `agent_manifest`, the path and sha256 of the manifest bytes it was read from (not compared); `verifier`, a version of how the evaluator scores (`early_game.VERIFIER`, or the reach task's with its stall bound); `interventions`, the planned messages and kill, only when there is a plan; and `restoration`, how the arena is put back. A field nothing reported is `null`, never a default. Absent in backfilled records and records from before it. |
| `files`, `evaluator_files` | Paths relative to the run directory of the result, the agent's manifest, trace, conversation, session, bash records, jobs (older runs), blobs, papercut log, rate-limit log and workspace copy, and the client frames' index, for each that exists; and the names of everything in the evaluator's run directory. |

Version identity is canonical: every number is hashed as a float, so a cap of 300 and 300.0 are one task version, and maps are hashed with sorted keys, so model tables or switches in another order are one setting. Two runs played under the same conditions when their trial descriptions hash alike (`run_record.comparison`). A run whose description is missing or has a `null` field (a client that did not report its FOV, a human's own client, an agent that wrote no manifest) compares with no other run.

The description was added to version 1 rather than making a version 2: no field changed its meaning, a reader that does not know it reads the rest as before, and a record without it reads as unknown conditions.

## Harbor export

`python -m liveeval export-harbor` (`liveeval/harbor_export.py`) writes run records as a [Harbor](https://github.com/harbor-framework/harbor) job directory, so Harbor's viewer and other readers of its format can read them. `run.json` stays the authority. The job directory has `config.json` (Harbor's `JobConfig`), `result.json` (its `JobResult`, without the trial results, as Harbor writes it while a job runs) and one directory per run, named by the run id, with:

- `config.json` and `result.json`: Harbor's `TrialConfig` and `TrialResult`.
- `agent/`: empty, unless `--include-raw` copies the agent's manifest, trace, conversation, papercut log and rate-limit log there. `--include-raw` also shows the free text below in full. None of that is covered by the allow-list, so the export only scrubs it: read it before it leaves the machine.
- `verifier/reward.json`: the rewards, for a valid scored run; `verifier/test-stdout.txt`: the record's `verifier` and `validity` sections, for a scored run.
- `artifacts/record.json`: the fields of the record that the export carries (`harbor_export.exported`), listed in `artifacts/manifest.json`.

An export may leave this machine, so it names no host, address, user or absolute host path. It is built from an allow-list: `exported` takes each field of the record by name, and a field the record gains later stays out until it is added there. From maps whose keys the record does not fix (switches, limits, milestones, model-call counts) it keeps only entries with a plain name and a number, flag or null. Text a person or program wrote shows only in a reduced form: a failure's type with a fixed message in place of its own; of the agent's flags, only those of a closed list (`--model`, `--disable-tool`, `--max-pause-minutes`, `--seconds`, `--no-auto-respawn`) with values of the expected form; a label other than `programming` or `human` as `label-` and the first 8 hex digits of its sha256, in the run id too; an agent outcome outside `time`, `stopped` and `rate-limited` as `other`. `--include-raw` shows that text in full. As a second layer, every file it writes or copies has each absolute host path cut to its last part, and each IPv4 address other than loopback, each IPv6 address, each host name in a `.local`, `.lan` or tailnet domain, each host this machine or any set's settings name (`_HOST`, `_NODE` and `_SSH` keys) and this user's name replaced (`harbor_export.scrub`). Patterns cannot find every private word in free text, which is why the text itself stays out by default. Paths in Harbor's fields (`trial_uri`, `trials_dir`, `jobs_dir`) are relative to the jobs directory.

`--out` must be new, empty or a job this command wrote (it leaves `.liveeval-harbor-export` there); such a job is replaced whole, so no file of an earlier export, such as the reward of a run since found invalid, survives. Trial and job ids are uuid5 of the run ids, so exporting the same runs again writes the same files. The pinned Harbor release (`harbor_export.HARBOR_VERSION`) checks the format: `liveeval/harbor_check.py` (`LIVE_TESTS.md`).

| run.json | Harbor |
|---|---|
| `task.id` (`early_game-3/pickaxe`) | `task_name`; `task_id` is a package id: org = scene, name = task, ref = `task.version` |
| `task.version` | `task_checksum`, `task_id.ref`, `config.task.ref` |
| `task.family` | `source` (the dataset in Harbor's evaluation key) |
| `task.cap_s` | `config.agent.override_timeout_sec` |
| `trial.run_id` (its label part reduced, below) | `trial_name` and the directory; `id` is its uuid5 |
| `trial.started_at`, `ended_at` | `started_at`, `finished_at` |
| `trial.set`, `player`; `description` server, client (without its machine), verifier, restoration | `config.environment.kwargs`; `config.environment.type` is `podman` for an agent. Harbor has no type for a human at a client, so a human trial names none (Harbor reads its default, `docker`) and `kwargs.note` says so |
| `agent.name`, `agent.version` | `agent_info.name`, `agent_info.version` (`unknown` when null) |
| the main model of `agent.models` (the description's `main_model` alias, else `main`) | `agent_info.model_info` (provider = route), `config.agent.model_name` |
| `agent` label, models, switches, frame size, flags, commit and hashes; `description.agent` | `config.agent.kwargs` (`settings` for the description's part) |
| `verifier.rewards` of a valid scored run | `verifier_result.rewards`, `verifier/reward.json` |
| a `rate-limited` run | `exception_info` of type `ApiRateLimitError`, no `verifier_result` |
| `outcome: failed`, `failure` | `exception_info` (`exception_type`, `exception_message`; no traceback), no `agent_result` |
| `usage.tokens` | `agent_result.n_input_tokens` (input + cache reads + cache writes), `n_cache_tokens` (cache reads), `n_output_tokens`; cache writes also in `metadata` |
| `usage.cost_usd` | `agent_result.cost_usd` |
| `usage` counts, `validity` | `agent_result.metadata` |
| `files` trace, conversation, manifest, papercuts, rate limits | copies in `agent/` with `--include-raw` |

Left out: `trial.host`, `trial.run_dir`, `agent.run_dir`, `agent.cmd`, `description.client.machine`, `description.agent_manifest`, `recordings`, `files`, `evaluator_files`, and any field not named in `exported`. No home in Harbor, so only in `artifacts/record.json` and, for scored runs, `verifier/test-stdout.txt`: `task` objective, seed and scene digest; `verifier` end, time to done, milestones, deaths, region and leaving it; `backfilled`. Harbor counts a run without a reward as 0 in its mean, so its mean counts rate-limited and failed runs, which `history` leaves out. There is no ATIF trajectory (`agent/trajectory.json`), and pass@k is left empty.

## The session store becomes text

`session.sqlite` in a controller agent run directory is its working state. Once the run is done, the user wants text, so `tools/logs_archive.py` converts it. A run is done when its manifest says `finished`. A `running` manifest means the agent may still write, and a killed agent leaves `running` forever. Neither is ever touched.

For each finished run with a `session.sqlite` that nothing has written to for 10 minutes (`--grace-minutes`):

1. It writes `session.jsonl`: a schema line, then one line `{"table": ..., "row": {...}}` per row of every table. A blob is `{"$blob": <base64>}`. A base64 PNG inside a row becomes `@@frame:<sha256>@@`, and the picture is the file `frames/<sha256[:16]>.png`. The recorder has saved most of these already, and the tool writes the rest.
2. It rebuilds every row from the text and the frame files, and compares them with a fresh read of the database, table by table (an empty table too). It also runs `PRAGMA quick_check`.
3. Only if all match, it writes `session_export` into `manifest.json` (file, rows per table, sha256 of the text) and deletes `session.sqlite`, `-wal` and `-shm`. If the check fails, the text is removed and the store stays.

This runs as soon as a run is old enough to be quiet, not after `--days`. A crash between the steps is safe: the next pass redoes the export. The controller agent had no command that resumed a finished run from its store, and the text holds every row.

## Guard log

`tools/guard/guard` writes `logs/hidden-client/guard-<stage>-<stamp>.jsonl`, one JSON object per line with `event` and `t_ms` (ms since the guard started). Past 20 MB only the critical events (`breach`, `summary`, `child_exited`, `window_list_failed`, `power_off`, `session_resigned`, `session_active`) are still written. The events that matter for a breach or a failure:

| Event | Meaning |
|---|---|
| `window_list_failed` | The macOS window list failed. Logged for the first failure of a run of consecutive failed ticks, with `session_on_console` (null when macOS gives no session) and `power_off_seen`. It is an error, not a breach: the guard keeps sampling. |
| `breach` | The game was frontmost, showed a window, the process list failed, the handshake was missing, or the guard was interrupted. `reason` and `detail` say which, and the guard exits 30 to 34. |
| `power_off`, `session_resigned`, `session_active` | macOS posted the NSWorkspace notice (restart, shutdown, logout, fast user switch). |
| `summary` | The last line, also printed on stdout. Besides the result and exit code it has `samples`, `window_list_failures` (ticks whose window list failed) and `window_list_failure_streaks` (runs of such ticks). |

## Retention

`python tools/logs_archive.py pack` (by hand or from cron) first exports sessions as above. It then packs each finished run older than 7 days (`--days`) into `logs/runs/<run-id>.tar.zst`, at zstd level 19 with long-distance matching. It reads the archive back and compares the sha256 of every file with the original before it removes the directory, and it puts `archived` on the index line. It never packs a run that is running, was killed, or still has a store. It also leaves a run alone that finished without an outcome (a live check). A second run changes nothing. `--dry-run` lists what it would do and touches nothing, `--keep-originals` keeps the directories.

`python tools/logs_archive.py extract <run-id>` brings a run back and leaves a `.extracted` marker. After `--days` more days `pack` removes the extracted copy if it still matches the archive.

PNG frames are stored as they are. Nothing re-encodes an image. Text compresses 7 to 20 times, frames 1.0 to 1.3 times (see "Sizes").

## The old logs

- The goal-first harness (removed, ADR-0020, tag `harnesses-final`) exported its store itself into `store.jsonl` and `frames/store-*.png`, checked it byte for byte, and set `store_deleted` in the manifest. `tools/logs_archive.py` takes those runs as they are.
- `tools/logs_backfill.py` (removed after it ran; it's at tag `harnesses-final`) turned every old SQLite store (`logs/agent-ts`, `logs/agent-ts-blocking`) into `logs/runs/legacy-<dir>-<stamp>/` with `store.jsonl`, `frames/` and a manifest. Each store was checked twice (the TypeScript exporter byte for byte, a Python check against the database), and only then deleted. A store whose episode had no outcome yet was left alone.
- Its `logs` command indexed the step logs and result files in `logs/agent/` (kind `steps` and `results`). Those files stay where they are, unchanged.

## Sizes

Two measurements. The first is a run of the goal-first harness, kept as a baseline: a real 90 s run through the real endpoint and bridge (`20261010-010837-live-proof`). The mac-b-vm VM was unreachable, so the client sat on a "Connection Lost" screen and no scene was built. The request, the response and the frames are real. The scoring files (`server.jsonl`, `positions.jsonl`, `result.json`) are not in this run.

| | Total | Per step (31 steps) |
|---|---|---|
| Whole run directory | 8.08 MB | 261 kB |
| `frames/` (33 PNGs, 110 to 255 kB each) | 7.77 MB | 250 kB |
| `calls.jsonl` | 170 kB | 5.5 kB |
| `steps.jsonl` | 36 kB | 1.2 kB |
| `store.jsonl` (the goal-first store, once) | 101 kB | 3.3 kB |
| `bridge_stats.jsonl`, `events.jsonl`, `manifest.json` | 10 kB | 0.3 kB |

Frames are 96% of a run. Plan on 6 to 12 MB for a 90 s run at 20 to 40 steps. A run that `liveeval` scores adds `positions.jsonl` (about 450 samples) and `server.jsonl`.

The second is a controller agent run scored by `liveeval` (`20261010-062301-gold-0-async`, 73 steps, 47 s). The whole directory is 11 MB, with 64 frames at 8.4 MB.

| | Size |
|---|---|
| `session.sqlite` | 1.49 MB |
| `session.jsonl` (the same rows, 733, as text) | 285 kB |
| `server.jsonl` | 305 kB |
| `events.jsonl` | 145 kB |
| `calls.jsonl` | 44 kB |
| `steps.jsonl` | 23 kB |

Packed at level 19 with the session as text, that run's text part goes from 816 kB to 41 kB (19.8 times) and its frames from 9.10 MB to 7.01 MB (1.3 times). The archive is 7.05 MB.

Packed (`tools/logs_archive.py`, level 19, long mode):

| | Before | After | Ratio |
|---|---|---|---|
| This run, text (JSON and JSONL) | 316 kB | 36 kB | 8.8 |
| This run, frames (PNG) | 7.77 MB | 7.73 MB | 1.00 |
| 85 legacy runs from old stores, text | 5.03 MB | 0.74 MB | 6.8 |
| 85 legacy runs, frames | 127.1 MB | 124.6 MB | 1.02 |

The PNGs are already compressed, and the archive does not change them, so they take the same space packed. Their size is the cost of keeping the exact frame the model saw. A lossless PNG optimizer might save some, but it would change the file hash that `calls.jsonl` records, so it is not done.

## Tests

`(cd tools && python -m unittest discover -s . -p "test_*.py")` for the index and the archive, including the session export on synthetic run directories (finished, running, killed, already packed, a failed check).
