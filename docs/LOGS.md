# Logs

The user keeps every log, so any decision can be replayed, studied, used to improve the prompt, or used as training data. Nothing deletes a log by itself. `logs/` is gitignored and local.

## One directory per run

`liveeval` writes `logs/runs/<run-id>/` for each run, early game, reach or bench. The run id is `YYYYMMDD-HHMMSS-early_game-<seed>-<task>-<label>` in local time, `...-bench-<task>-<seed>-<label>` for a bench run, with the set's name after the time for a set other than `lamo`.

| File | Holds |
|---|---|
| `run.json` | The run record ("The run record" below). |
| `result.json` | The score as a flat row, written from `run.json` (`LIVE_TESTS.md`). |
| `verifier.json` | The record's `verifier` section, written once play ends, before the world is put back and the agent's records are read, so a run that then fails, its cleanup included, keeps its score (`liveeval rescore`). |
| `rescored.json` | Only after `liveeval rescore --write`: the record the current code would write for the run (`LIVE_TESTS.md`, "Validity"). `run.json` stays as it was. |
| `description.json` | The trial description, written before the run and again once the agent's manifest is read. |
| `spec.json` | The run spec as the run played it (`LIVE_TESTS.md`, "The run spec"): a spec `liveeval run` takes again. |
| `agent-spec.json` | The spec the agent was given: the run's, playing the drawn objective for the run's cap. Runs from before run specs have `ai-config.json`, the agent's model table, instead. |
| `agent.stderr.log` | What the agent printed to stderr. |
| `server.jsonl` | The lamo-telemetry events of the run. |
| `server-recording.json` | The record's `recordings.server`: whether that telemetry is whole (`ok`), lost events (`lossy`, with the counts) or could not be copied (`unavailable: ...`), written with it, so a run whose cleanup then fails keeps it (`liveeval rescore`). |
| `client-frames/` | The client's own screen about once a second while an agent runs, as `<capture ms>.jpg` (source size, JPEG quality 70), and `index.jsonl`, one line per frame kept, oldest first: `at` (capture time, ms since the epoch), `file`, `frame` and `screen` (the bridge's ids), `bytes` and `encode_ms`. |
| `resources.jsonl` | One line a second of what the host and the run's processes used, the client's frames and the server's tick, from before the contestant starts until play ends ("Resources" below). |
| `client-gc.log` | The client JVM's garbage-collection log over the same time, copied from the set's client when it runs on this host (`clientGcLog` in `tools/src/site.ts`). |
| `reconcile.stderr.log` | After a planned kill (`LIVE_TESTS.md`, "Kills mid-run"). |
| `bots/`, `<bot>.log` | A bench task's test bot (`LIVE_TESTS.md`, "Bench tasks"). |

`server.jsonl`, `client-frames/`, `resources.jsonl` and `client-gc.log` are evaluator data: the agent never sees them, and they never reach a model request. The agent's own records are apart ("Programming agent runs").

The controller agent (tag `controller-agent-final`) wrote its files into the same directory; its `logs/runs/index.jsonl`, `logs/agent/` step logs and `logs/runs/legacy-*/` exports stay as they are, and its archive and index tools are at that tag.

## Programming agent runs

`sandbox/` writes a run of the programming agent (`agent`) or of one program (`program run`) to `<runs-root>/<run-id>/`, below the `--runs-root` it is given. The run id is `YYYYMMDD-HHMMSS-agent` or `YYYYMMDD-HHMMSS-program`, local time. The run has three parts, each mode 0700, and its layout is `runLayout` in `sandbox/src/runtime.ts`:

| Part | Holds |
|---|---|
| `workspace/` | What the agent's code wrote. The only part mounted into the sandbox (read-write, at `/work`). Its files belong to the container user, a subordinate uid, so read them with `podman unshare`. |
| `control/` | `broker.sock`, `fork.sock`, `runtime.sock`, `host.json` (what `reconcile` finds a dead run's leftovers by; `sandbox/README.md`, "Stop and reconcile") and `trace.jsonl`: one line per span or event (turn, compaction summary, tool call, bash command, execution, model call, game action, observation, event, log, papercut report, and the `phase` span `post-run` that the post-run turn's turns hang under), each with run, execution, span and parent ids. The directory is never mounted; each sandbox gets only its broker socket. The broker writes the trace. Execution spans record `socket` as `main` or `fork`, and `fork` as the fork id when its claimed parent names a registered fork bash span, otherwise null. |
| `records/` | `manifest.json` (`status` `running`, then `finished` with the end time, outcome and failed cleanup steps, or `interrupted` once `reconcile` settled a run whose runtime died), `sdk/` and `docs/` (the SDK the run used and its generated docs, mounted read-only), `bash/<id>.json` (each bash command's record; its whole log is `workspace/.bash/<id>.log`), `blobs/<sha256>` (model bodies and program sources), `papercut.jsonl`, `rate-limits.jsonl` (the rate-limit pause's `rate-limit-wait`, `rate-limit-resume`, `rate-limit-give-up` and `model-error` lines and the control outages' `control-lost`, `control-regained` and `control-give-up` lines, which the evaluator follows; `sandbox/README.md`, "Rate limits"), and `workspace/`, the workspace copied at the end without its symlinks, FIFOs, sockets and devices. An `agent` run adds `session.sqlite`, the main loop's pi-durable store, `conversation.txt`, its conversation as text, and `carry.txt`, the conversation a continued run starts from. All stay. |

`manifest.json`, `bash/<id>.json` and each line of `papercut.jsonl` name their schema version in `schemaVersion`, from version 1 on; records written before have none. A reader in TypeScript imports the types of these records, and a parser for each, from `sandbox/src/records.ts`. A parser reads a record of the current version strictly, and one without a version, written since the REPL was removed, with the fields added since optional. It refuses another version with `RecordVersionUnknown`, a record from before the REPL was removed with `RecordFromReplEra` (tag `repl-era-readers-final` reads those runs), and any other record that breaks its schema, as the half-written last line of a live run's trace does, with the record's own tagged error.

`run-viewer/` shows these runs, live or replayed. It caches the summaries it has a model write of a run in `logs/run-summaries/<run-id>.json`, outside the run (`run-viewer/README.md`, "Summaries"). The decisions on the runs' papercut reports are `logs/papercuts/decisions.jsonl`, one line per decision, appended by the viewer (`run-viewer/README.md`, "Papercuts") and never inside a run. The evaluator's records of a run go under a separate root named by the same run id, never below the runs root and never mounted (#77). `liveeval` uses `logs/programming-runs/` as the runs root and keeps its own files in `logs/runs/<run-id>/` (`LIVE_TESTS.md`, "The agent").

## Latency

An applied game action's trace line has `attrs.sentAt`, when the SDK sent it (the program's claim), and `attrs.latency`, when it passed each later stage, every time in milliseconds since the epoch on the broker's clock. The bridge's times come over through the clock offset the bridge port measures, so they are as good as that offset: each may be off against `bridgeSentAt` by up to `clockUncertaintyMs`, half the round trip of the clock comparison (a few ms, more on a loaded host). A stage the broker never learned, as on a mod too old to report it, is null.

| Field | When |
|---|---|
| `bridgeSentAt` | the broker sent the input to the bridge, before its first attempt |
| `modReceivedAt` | the mod admitted it |
| `appliedAt` | the client tick applied it |
| `firstFrame` | `{frame, at}`: the first frame captured after it was applied, and when; null when none was named within 500 ms of the answer |
| `fps`, `tickIntervalMs` | the client's pace then: frames drawn in the last second and the time between its last two ticks |
| `clockUncertaintyMs` | not a stage: the error bound of the bridge's times, null before the clocks were compared |

The line's `start` is when the broker got the request and its `end` when it answered. A hold (a move or a held button) answers when it ends, so its end says nothing of latency. An observation's line has `sentAt` and `frameCapturedAt`, when its frame was captured. Its time includes its wait for the frame that shows the latest input, up to 500 ms (`mcsdk/README.md`, `observe`), and the bridge's wait for a frame from after the latest client tick, at most 100 ms (`mod/README.md`, "Frames drawn on demand").

`code.latency` in the run record and the run viewer's latency row reduce these to nearest-rank p50, p90 and p99 per stage over the played window (`LIVE_TESTS.md`, "Code metrics"): `sdk_to_broker` (`sentAt` to `start`), `broker_to_bridge`, `bridge_to_mod`, `mod_to_tick`, `tick_to_answer` (only clicks, keys and turns), `tick_to_frame`, `action_to_frame` (`sentAt` to the first frame), `observe` (`sentAt` to `end`), `frame_age` (capture to `end`), `fps` and `tick_interval`. The viewer counts over the whole trace.

## The run record

Every run leaves `run.json`: one record in a versioned shape that stays stable as the agent changes, so runs of one task can be compared across versions of the agent (`bun run liveeval history`, `LIVE_TESTS.md`). It is the evaluator's record of the run; `result.json` is written from it, for the readers that take the flat row. The evaluator writes `run.json`, `result.json` and `description.json`, and the readers decode them, with the Schemas of `@lamo/liveeval/run-record` (`liveeval/src/run-record.ts`). Its sections follow Harbor's trial result, and "Harbor export" below maps them:

| Section | Holds |
|---|---|
| `schema_version`, `backfilled` | `1`. A change a reader of version 1 could misread gets a new number, and the reader refuses numbers it does not know. `backfilled` is true for a record written later from an older run's `result.json`. |
| `outcome` | `scored`, or `failed`: the attempt ended without a score, and `failure` holds the exception's type and message in place of `verifier`, `validity`, `usage` and `recordings`. |
| `task` | `id` (`<scene>/<task>`, as `early_game-3/pickaxe`), scene, objective and cap, and `version`, a short sha256 of the scene digest, the objective, the cap and, from the first revision TypeScript draws, the family's or bench task's revision: two runs of one version played the same task. |
| `agent` | Its name (`programming` or `human`), label, command, flags and run directory, and `version`. The version is the first 12 digits of the commit in the agent's manifest, then `-dirty-` and the first 8 of the sha256 of the tracked diff when tracked files differ from it, then `-untracked-` and the first 8 of the sha256 of the untracked files git does not ignore (their paths and contents) when there are any. It is `null` for a human, and for a dirty manifest from before untracked files were hashed, whose code is not known. Then what else sets its runs apart: model aliases, the client's frame size and the manifest's switches. |
| `trial` | Run id, set, host, player, the run directory, and in UTC when the directory was made and when the record was written. |
| `verifier` | `rewards` (`{"done": 1.0}` or `0.0`), and how the run ended, time to done, milestones, deaths, the restored region and whether and when the player left it; for the reach task also `reach`, its distances, falls and stall bound (`LIVE_TESTS.md`, "The reach task"). |
| `interventions` | Only in a run with a plan: the kill the evaluator sent and what it did (`LIVE_TESTS.md`, "Kills mid-run"). |
| `validity` | `status` (`ok`, or one of `options-changed`, `telemetry-lost`, `off-world`, `rate-limited`, `unavailable` and `no-play`: not a valid score; `LIVE_TESTS.md`, "Validity"), `client_options_changed` (the guarded client settings that differ from the template or from before the run), paused time, the unresumed wait, rate-limited calls, the agent's outcome and, for an agent's run, `availability`: the window of play from the agent's start to its post-run turn (`window_s`), the seconds outside the frozen time (`paused_s`; none in a team run, whose game plays on) lost to rate-limit pauses, control outages, client outages and model outages (`out_s`; records from before model outages were counted have no `model_error`), and the share of the unfrozen window with none (`available_share`). |
| `client_ready` | What the ready probe did to the agent's client before the run (`LIVE_TESTS.md`, "Running a task"): `attempts`, one for each time one of its two steps ran (two when both passed at once; one when the run failed in the first step on RCON), the client `restarts` they led to (at most two), `checks` of the last attempt of each step (`ticking`, `in_player_list`, `lease_renewal`, `noop_input`, `game_screen`, `frame_fresh`, `tick_pace`; `true`, `false`, or `null` where no attempt got to it; `tick_pace` only in a run whose `server.tick_rate` is over 20), `noop_input_ms` (the time to a no-op input the client tick ended, with the lease renewal before it), `lease_rtt_ms` (the control lease's renewal round trip, #257), `tick_interval_ms` (the client's tick interval the pace check measured, only where it ran) and `failure`, the reason the probe gave up, `null` when it did not. Also in a failed record. Absent for a human, for a run that failed before the probe, and in records from before it. |
| `usage` | Cost, tokens and the counts of the trace and records. `null` for a human. |
| `code` | What the agent's code did: executions, programs, reruns, time running programs against time in a turn and idle, game requests and plumbing errors, AI calls, papercuts (`LIVE_TESTS.md`, "Code metrics"). Only for an agent, and not in records from before it. It stays out of the Harbor export. |
| `recordings` | The summaries of the server's telemetry (its `status`: `ok`, `lossy` with the plugin's `dropped` and `io_errors` counts when it lost events, and `events` when its file could not be copied either, or `unavailable: ...`), of the client frames and, from records written since it, of the resources (`resources`, "Resources" below). |
| `description` | The trial description: what the attempt was played under, fixed before it started. It is written to `description.json` beside the record, with the task: the evaluator's part before the contestant starts, and again with the agent's part once the agent's manifest is read, which the runtime writes before it first asks anything of the game. An attempt cut short keeps it; the record copies the last one. `set`; `server`, Paper's version and the telemetry plugin's release and jar sha256, as the running server reports them in `/lamo run status`; `client`, as it reports itself after the ready probe (before it, in a run the probe failed): the machine it renders on (the host of the set's `MC_CLIENT_SSH`, else the evaluator's), and the Minecraft version, the mod's release and jar sha256, renderer, FOV and brightness (`gamma`) of the bridge's `/health` and the source frame size; `agent`, from the manifest the runtime writes before the agent acts, read once when it appears: the sandbox image's id (`image_id`, podman's digest of its config), in descriptions from the Python evaluator only, the broker `protocol` the agent's code spoke (runs of different protocols do not compare; the TypeScript runtime records none; the manifest's `code` names the SDK and broker), models, main model, tools and those disabled, limits (`resources`), the rate-limit pause policy, switches, `knowledge` (`seedSha256`, the sha256 of the files a seed put in the agent's `/work/docs` and `/work/code`, `null` when no seed was given; `wikiSha256`, the sha256 of the game wiki copied into `/work/wiki`, present only when the run had the wiki; `libraryCommit`, the commit of the library mounted at `/library`, only in a run that had one, ADR-0050; a description that predates `knowledge` has none, which is unknown), `image_window` (the fewest and most of the newest tool-result images since the last compaction the main loop sends the model, `{min, max}`; runs with another window do not compare; a description from before it has none, and a manifest without it makes it `null`, which is unknown), `compaction` (the run spec's compaction thresholds and summary prompt, only when it set some) and flags (none since run specs), or `null` for a human, and `agent_manifest`, the path and sha256 of the manifest bytes it was read from (not compared); `verifier`, a version of how the evaluator scores (`early_game.VERIFIER`, or the reach task's with its stall bound; a team player's is the task's as a team's, `teamN-` before it, `liveeval/src/team-score.ts`); `interventions`, the planned messages and kill, only when there is a plan; `spec_digest`, the digest of the run spec but its label, play, time cap and retries (the task's `cap_s` and `version` hold the cap), its `server.tick_rate` only when that is not 20, and its paths only as given or not (`LIVE_TESTS.md`, "The run spec"), so runs of one spec compare (absent before run specs); `team_digest`, in a team player's record only, the digest of the team spec (but `save_world_as`) and each player's name, `spec_digest` and the hashes of the knowledge it was given, so team runs compare only with runs of the same team (absent in solo runs and older team records); and `restoration`, how the arena is put back, or for a bench run the template the task world was copied from (`world-template`, with its name, seed and sha256), and `world_settings`, the commands that set the world the player plays in (the arena's noon, clear weather and peaceful; a bench or free play run's task world rules). A field nothing reported is `null`, never a default. Absent in backfilled records and records from before it. |
| `spec` | The run spec as the run played it, the same as `spec.json`. Absent before run specs. |
| `files`, `evaluator_files` | Paths relative to the run directory of the result, the agent's manifest, trace, conversation, session, bash records, blobs, papercut log, rate-limit log and workspace copy, and the client frames' index, for each that exists; and the names of everything in the evaluator's run directory. |

Version identity is canonical: every number is hashed as a float, so a cap of 300 and 300.0 are one task version, and maps are hashed with sorted keys, so model tables or switches in another order are one setting. A digest is the first 12 hex digits of the sha256 of Python's `json.dumps` text of that value; `@lamo/liveeval/run-record` writes that text (`canonical`), so runs recorded by the Python evaluator keep their digests. Two runs played under the same conditions when their trial descriptions hash alike (`comparison` in `liveeval/src/run-record.ts`). A run whose description is missing or has a `null` field (a client that did not report its FOV, a human's own client, an agent that wrote no manifest) compares with no other run.

The description was added to version 1 rather than making a version 2: no field changed its meaning, a reader that does not know it reads the rest as before, and a record without it reads as unknown conditions.

## Resources

`liveeval` samples the run's resources once a second into `resources.jsonl` (`liveeval/src/resources.ts`); each line is a `ResourceSample` of `liveeval/src/resource-record.ts`, which also reads them back. Rates are over the second before the sample's `at` (ms since the epoch). The recorder matches sandbox containers to the workspace's real path, so a detached checkout can link its `logs/` to another checkout's logs.

| Field | Holds |
|---|---|
| `host` | `cpus` (the CPUs in `/proc/stat`), `load1`, `busy` (the share of all CPUs not idle) and `pressure` |
| `parts` | `client` (the set's client: the session of its cage, with the JVM and Xwayland), `display` (cage and Xwayland of it), `server` (Paper), `broker` (the agent's runtime process, which holds the broker and the main loop) and `sandbox` (the run's sandbox containers, forks included). Each is `cpu` in cores, `memory_mb` and `pressure`, or null where the part is not on this host or not running. A part whose processes have a cgroup to themselves (the client's and the server's systemd scopes, a container's) is read from that cgroup: `cpu.stat`, `memory.current` and its pressure. Any other is read from `/proc` (CPU time and RSS), with `pressure` null. |
| `frames` | The client's frames from the bridge's `GET /stats`, which the recorder resets every second (`mod/README.md`, "Capture and timing"): `fps` and `frame_ms_max` of drawn frames, `loop_fps`, `loop_ms_p99` and `loop_ms_max` of loop cycles. With frames drawn on demand `fps` follows what asks for frames; the loop shows how the client keeps up. |
| `tick` | The server's `tick query` (`mean_ms`, `p99_ms` of its last 100 ticks), every 5 s on an RCON connection of the recorder's own; null in the other samples |

`pressure` is PSI's `some` stall time in ms per second for `cpu`, `memory` and `io`. The summary in the run record, `recordings.resources`, has the samples' count, the drawn and loop fps at p50 and p1 (the rate 99% of seconds reached), the longest loop cycle, the highest tick p99, the seconds with `load1` above the CPU count, and the GC pauses of `client-gc.log` (count, total and longest, ms), null when there is no log.

## Harbor export

`bun run liveeval export-harbor` (`liveeval/src/harbor-export.ts`) writes run records as a [Harbor](https://github.com/harbor-framework/harbor) job directory, so Harbor's viewer and other readers of its format can read them. `run.json` stays the authority. The job directory has `config.json` (Harbor's `JobConfig`), `result.json` (its `JobResult`, without the trial results, as Harbor writes it while a job runs) and one directory per run, named by the run id, with:

- `config.json` and `result.json`: Harbor's `TrialConfig` and `TrialResult`.
- `agent/`: empty, unless `--include-raw` copies the agent's manifest, trace, conversation, papercut log and rate-limit log there. `--include-raw` also shows the free text below in full. None of that is covered by the allow-list, so the export only scrubs it: read it before it leaves the machine.
- `verifier/reward.json`: the rewards, for a valid scored run; `verifier/test-stdout.txt`: the record's `verifier` and `validity` sections, for a scored run.
- `artifacts/record.json`: the fields of the record that the export carries (`exported`), listed in `artifacts/manifest.json`.

An export may leave this machine, so it names no host, address, user or absolute host path. It is built from an allow-list: `exported` takes each field of the record by name, and a field the record gains later stays out until it is added there. From maps whose keys the record does not fix (switches, limits, milestones, model-call counts) it keeps only entries with a plain name and a number, flag or null. Text a person or program wrote shows only in a reduced form: a failure's type with a fixed message in place of its own; of the agent's flags, only those of a closed list (`--model`, `--disable-tool`, `--max-pause-minutes`, `--seconds`) with values of the expected form; a label other than `programming` or `human` as `label-` and the first 8 hex digits of its sha256, in the run id too; an agent outcome outside `time`, `finished`, `stopped`, `rate-limited` and `spend-capped` (an end of runs from before spend caps were dropped) as `other`. `--include-raw` shows that text in full. As a second layer, every file it writes or copies has each absolute host path cut to its last part, and each IPv4 address other than loopback, each IPv6 address, each host name in a `.local`, `.lan` or tailnet domain, each host this machine or any set's settings name (`_HOST`, `_NODE` and `_SSH` keys) and this user's name replaced (`scrubber`). Patterns cannot find every private word in free text, which is why the text itself stays out by default. Paths in Harbor's fields (`trial_uri`, `trials_dir`, `jobs_dir`) are relative to the jobs directory.

`--out` must be new, empty or a job this command wrote (it leaves `.liveeval-harbor-export` there); such a job is replaced whole, so no file of an earlier export, such as the reward of a run since found invalid, survives. Trial and job ids are uuid5 of the run ids, so exporting the same runs again writes the same files. Numbers keep Python's int or float form, as Harbor's models do. The pinned Harbor release (`HARBOR_VERSION`) checks the format: `bun run liveeval harbor-check`, which runs `liveeval/harbor_check.py` (`LIVE_TESTS.md`).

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
| an `options-changed` run | `exception_info` of type `ClientOptionsChanged` naming the settings, no `verifier_result` |
| a `telemetry-lost` run | `exception_info` of type `TelemetryLost`, no `verifier_result` |
| an `off-world` run | `exception_info` of type `OffTaskWorld`, no `verifier_result` |
| an `unavailable` or `no-play` run | `exception_info` of type `AgentUnavailable` with its available share and outages, no `verifier_result` |
| `outcome: failed`, `failure` | `exception_info` (`exception_type`, `exception_message`; no traceback), no `agent_result` |
| `usage.tokens` | `agent_result.n_input_tokens` (input + cache reads + cache writes), `n_cache_tokens` (cache reads), `n_output_tokens`; cache writes also in `metadata` |
| `usage.cost_usd` | `agent_result.cost_usd` |
| `usage` counts, `validity` | `agent_result.metadata` |
| `files` trace, conversation, manifest, papercuts, rate limits | copies in `agent/` with `--include-raw` |

Left out: `trial.host`, `trial.run_dir`, `agent.run_dir`, `agent.cmd`, `description.client.machine`, `description.agent_manifest`, `recordings`, `files`, `evaluator_files`, and any field not named in `exported`. No home in Harbor, so only in `artifacts/record.json` and, for scored runs, `verifier/test-stdout.txt`: `task` objective, seed and scene digest; `verifier` end, time to done, milestones, deaths, region and leaving it; `backfilled`. Harbor counts a run without a reward as 0 in its mean, so its mean counts rate-limited and failed runs, which `history` leaves out. There is no ATIF trajectory (`agent/trajectory.json`), and pass@k is left empty.

## Guard log

`tools/guard/guard` writes `logs/hidden-client/guard-<stage>-<stamp>.jsonl`, one JSON object per line with `event` and `t_ms` (ms since the guard started). Past 20 MB only the critical events (`breach`, `summary`, `child_exited`, `window_list_failed`, `power_off`, `session_resigned`, `session_active`) are still written. The events that matter for a breach or a failure:

| Event | Meaning |
|---|---|
| `window_list_failed` | The macOS window list failed. Logged for the first failure of a run of consecutive failed ticks, with `session_on_console` (null when macOS gives no session) and `power_off_seen`. It is an error, not a breach: the guard keeps sampling. |
| `breach` | The game was frontmost, showed a window, the process list failed, the handshake was missing, or the guard was interrupted. `reason` and `detail` say which, and the guard exits 30 to 34. |
| `power_off`, `session_resigned`, `session_active` | macOS posted the NSWorkspace notice (restart, shutdown, logout, fast user switch). |
| `summary` | The last line, also printed on stdout. Besides the result and exit code it has `samples`, `window_list_failures` (ticks whose window list failed) and `window_list_failure_streaks` (runs of such ticks). |
