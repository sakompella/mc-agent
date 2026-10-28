# Logs

The user keeps every log, so any decision can be replayed, studied, used to improve the prompt, or used as training data. Nothing deletes a log by itself. `logs/` is gitignored and local.

## One directory per run

`logs/runs/<run-id>/`. The run id is `YYYYMMDD-HHMMSS-<scene>-<label>` in local time; an early-game run's is `YYYYMMDD-HHMMSS-early_game-<seed>-<task>-<label>`. `liveeval` writes the evaluator's files there: `run.json` (the run record, below), `result.json` (the score as a flat row, written from it, `LIVE_TESTS.md`), and for an agent run `ai-config.json` (its model table), `agent.stderr.log`, `client-frames/`, and after a planned kill `reconcile.stderr.log` (`LIVE_TESTS.md`, "Kills mid-run"). The programming agent keeps its own records apart ("Programming agent runs" below).

The controller agent (tag `controller-agent-final`) wrote its files into the same directory, as in the table below (for example `20261010-062301-gold-0-async`). It stamped its own times in UTC (`...Z`), `liveeval` and the old harness in local time.

| File | Written by | Holds |
|---|---|---|
| `manifest.json` | agent | `status` (`running` while the agent lives, `finished` at the end, nothing else), start and end, outcome, steps, argv, limits, model and request fields, controllers, objective, label, and `context` (scene family, seed and digest from `liveeval`). |
| `steps.jsonl` | agent | One line per decision outcome (`liveeval` reads it): the step, path, control and amount, reason, action and decision ids, the frame's age, latency, usage, timeout, `dropped_stale`, error and `refused`. `refused` is null for an input the bridge applied, and the rejection reason for a reply or action that was refused. A decision that failed, or an action that was superseded, cancelled or whose application is unknown, writes no line. `dropped_stale` is true for a `stale-basis` or `intervening-input` refusal. A log from before `refused` has no such key, and its lines are all applied. |
| `calls.jsonl` | agent | One line per model call, the main model's and the movement and GUI controllers': service, model, latency, stop reason, usage, tool calls, text and thinking summary, and the error. A call on a classifier (instinct on the Decider or Mercury Decide) has `result.answer`: the probability of every choice, the service's `confidence`, the model it says answered and its provider. |
| `timings.jsonl` | agent | One line per timing span: every frame fetch, model request and input post, with its parts and the bridge's own times . |
| `events.jsonl` | agent | Every session event: boot, operator messages, turns, decisions, actions, `say` and `claim`, timers. Plus one `refused` line (`path`, `intent`, `reason`) for each reply or direct action the session did not admit (a hand-back, a failure or a GUI completion whose request is no longer current is refused the same way, with `intent` null), and an `error` line for each agent error. A refusal later, by the input controller or the bridge, is the action's `rejected` outcome on its `action` line. |
| `frames/` | agent | The frames the controllers saw, named `<sha256[:16]>.png`, once per content. |
| `session.sqlite` | agent | The agent's pi-durable store, with the whole conversation. Kept unchanged after the run. |
| `server.jsonl` | `liveeval` | The lamo-telemetry events of the run. Evaluator data only. |
| `positions.jsonl` | `liveeval` | The RCON position samples and the lava entry times. |
| `result.json` | `liveeval` | The full result row. An early-game task run (`LIVE_TESTS.md`, "Early-game tasks") writes a task score instead: `milestones`, `time_to_done_s`, `mind_turns`. It has `server.jsonl` but no `positions.jsonl`, and its run id is `<time>-early_game-<seed>-<task>-<label>`, with the label `human` for a human. |
| `targets.jsonl` | `liveeval session` | An open session only: each gold target shown, with its cells, `placed_wall` and `reached_wall` (`docs/LIVE_TESTS.md` at tag `controller-agent-final`, "Open sessions in the normal world"). Its `positions.jsonl` has no lava column. Both hold coordinates, and the run directory is the agent's own: the agent only writes there and must not read it. |
| `agent.stderr.log` | `liveeval` | What the agent printed to stderr. |
| `client-frames/` | `liveeval` | A programming-agent run only: the client's own screen about once a second while the agent runs, as `<capture ms>.jpg` (source size, JPEG quality 70), and `index.jsonl` with one line per frame kept, oldest first: `at` (the client's capture time, ms since the epoch), `file`, `frame` and `screen` (the bridge's ids), `bytes` and `encode_ms`. Evaluator data: never mounted for the agent, shown in the run viewer. |
| `run.json` | `liveeval` | An early-game task run only: the run record ("The run record" below). |
| `init.txt`, `bot.jsonl`, `script.jsonl`, `agent-<n>.stdout.log`, `agent-<n>.stderr.log`, `bot.out.log` | `liveeval chat` | The chat test only (`docs/LIVE_TESTS.md` at tag `controller-agent-final`, "Chat test"): the opening message, the test bot's events, the script's steps, and the output of each agent process and of the bot. Its `result.json` is the chat result, not a scene score. The run id is `<YYYYMMDD-HHMMSS>-chat`. |

Privileged data (positions, telemetry, the scene) is in the evaluator's files and in the manifest `context`. It never reaches a model request. `calls.jsonl` and the session store hold what the models were sent and what they answered, and nothing else.

## Programming agent runs

`sandbox/` writes a run of the programming agent (`agent`) or of one program (`program run`) to `<runs-root>/<run-id>/`, below the `--runs-root` it is given. The run id is `YYYYMMDD-HHMMSS-agent` or `YYYYMMDD-HHMMSS-program`, local time. The run has three parts, each mode 0700, and its layout is `runLayout` in `sandbox/src/runtime.ts`:

| Part | Holds |
|---|---|
| `workspace/` | What the agent's code wrote. The only part mounted into the sandbox (read-write, at `/work`). Its files belong to the container user, a subordinate uid, so read them with `podman unshare`. |
| `control/` | `broker.sock`, `fork.sock`, `runtime.sock`, `host.json` (what `reconcile` finds a dead run's leftovers by; `sandbox/README.md`, "Stop and reconcile") and `trace.jsonl`: one line per span or event (turn, tool call, bash command, execution, model call, game action, observation, event, log, papercut report, and the `phase` span `post-run` that the post-run turn's turns hang under), each with run, execution, span and parent ids. The directory is never mounted; each sandbox gets only its broker socket. The broker writes the trace. Execution spans record `socket` as `main` or `fork`, and `fork` as the fork id when its claimed parent names a registered fork bash span, otherwise null. |
| `records/` | `manifest.json` (`status` `running`, then `finished` with the end time, outcome and failed cleanup steps, or `interrupted` once `reconcile` settled a run whose runtime died), `sdk/` and `docs/` (the SDK the run used and its generated docs, mounted read-only), `bash/<id>.json` (each bash command's record; its whole log is `workspace/.bash/<id>.log`), `blobs/<sha256>` (model bodies and program sources), `papercut.jsonl`, `rate-limits.jsonl` (the rate-limit pause's `rate-limit-wait`, `rate-limit-resume` and `rate-limit-give-up` lines, which the evaluator follows; `sandbox/README.md`, "Rate limits"), and `workspace/`, the workspace copied at the end without its symlinks, FIFOs, sockets and devices. An `agent` run adds `session.sqlite`, the main loop's pi-durable store, and `conversation.txt`, its conversation as text. Both stay. |

`manifest.json`, `bash/<id>.json` and each line of `papercut.jsonl` name their schema version in `schemaVersion`, from version 1 on; records written before have none. A reader in TypeScript imports the types of these records, and a parser for each, from `sandbox/src/records.ts`. A parser reads a record of the current version strictly, and one without a version, written since the REPL was removed, with the fields added since optional. It refuses another version with `RecordVersionUnknown`, a record from before the REPL was removed with `RecordFromReplEra` (tag `repl-era-readers-final` reads those runs), and any other record that breaks its schema, as the half-written last line of a live run's trace does, with the record's own tagged error.

`run-viewer/` shows these runs, live or replayed. It caches the summaries it has a model write of a run in `logs/run-summaries/<run-id>.json`, outside the run (`run-viewer/README.md`, "Summaries"). The decisions on the runs' papercut reports are `logs/papercuts/decisions.jsonl`, one line per decision, appended by the viewer (`run-viewer/README.md`, "Papercuts") and never inside a run. The evaluator's records of a run go under a separate root named by the same run id, never below the runs root and never mounted (#77). `liveeval` uses `logs/programming-runs/` as the runs root and keeps its own files in `logs/runs/<run-id>/` (`LIVE_TESTS.md`, "The agent").

## Latency

An applied game action's trace line has `attrs.sentAt`, when the SDK sent it (the program's claim), and `attrs.latency`, when it passed each later stage, every time in milliseconds since the epoch on the broker's clock. The bridge's times come over through the clock offset the bridge port measures, so they are as good as that offset (a few ms); a stage the broker never learned, as on a mod too old to report it, is null.

| Field | When |
|---|---|
| `bridgeSentAt` | the broker sent the input to the bridge, before its first attempt |
| `modReceivedAt` | the mod admitted it |
| `appliedAt` | the client tick applied it |
| `firstFrame` | `{frame, at}`: the first frame captured after it was applied, and when; null when none was named within 500 ms of the answer |
| `fps`, `tickIntervalMs` | the client's pace then: frames per second and the time between its last two ticks |

The line's `start` is when the broker got the request and its `end` when it answered. A hold (a move or a held button) answers when it ends, so its end says nothing of latency. An observation's line has `sentAt` and `frameCapturedAt`, when its frame was captured.

`code.latency` in the run record and the run viewer's latency row reduce these to nearest-rank p50, p90 and p99 per stage over the played window (`LIVE_TESTS.md`, "Code metrics"): `sdk_to_broker` (`sentAt` to `start`), `broker_to_bridge`, `bridge_to_mod`, `mod_to_tick`, `tick_to_answer` (only clicks, keys and turns), `tick_to_frame`, `action_to_frame` (`sentAt` to the first frame), `observe` (`sentAt` to `end`), `frame_age` (capture to `end`), `fps` and `tick_interval`. The viewer counts over the whole trace.

## Controller run index

`logs/runs/index.jsonl` is the frozen index of controller-agent runs. Programming-agent runs are not in it. The controller run directories and their session stores stay as they are. Nothing converts, archives or deletes them automatically.

## The run record

Every early-game run leaves `run.json`: one record in a versioned shape that stays stable as the agent changes, so runs of one task can be compared across versions of the agent (`bun run liveeval history`, `LIVE_TESTS.md`). It is the evaluator's record of the run; `result.json` is written from it, for the readers that take the flat row. The evaluator writes `run.json`, `result.json` and `description.json`, and the readers decode them, with the Schemas of `@lamo/liveeval/run-record` (`liveeval/src/run-record.ts`). Its sections follow Harbor's trial result, and "Harbor export" below maps them:

| Section | Holds |
|---|---|
| `schema_version`, `backfilled` | `1`. A change a reader of version 1 could misread gets a new number, and the reader refuses numbers it does not know. `backfilled` is true for a record written later from an older run's `result.json`. |
| `outcome` | `scored`, or `failed`: the attempt ended without a score, and `failure` holds the exception's type and message in place of `verifier`, `validity`, `usage` and `recordings`. |
| `task` | `id` (`<scene>/<task>`, as `early_game-3/pickaxe`), scene, objective and cap, and `version`, a short sha256 of the scene digest, the objective, the cap and, from the first revision TypeScript draws, the family's or bench task's revision: two runs of one version played the same task. |
| `agent` | Its name (`programming` or `human`), label, command, flags and run directory, and `version`. The version is the first 12 digits of the commit in the agent's manifest, then `-dirty-` and the first 8 of the sha256 of the tracked diff when tracked files differ from it, then `-untracked-` and the first 8 of the sha256 of the untracked files git does not ignore (their paths and contents) when there are any. It is `null` for a human, and for a dirty manifest from before untracked files were hashed, whose code is not known. Then what else sets its runs apart: model aliases, the client's frame size and the manifest's switches. |
| `trial` | Run id, set, host, player, the run directory, and in UTC when the directory was made and when the record was written. |
| `verifier` | `rewards` (`{"done": 1.0}` or `0.0`), and how the run ended, time to done, milestones, deaths, the restored region and whether and when the player left it; for the reach task also `reach`, its distances, falls and stall bound (`LIVE_TESTS.md`, "The reach task"). |
| `interventions` | Only in a run with a plan: the kill the evaluator sent and what it did (`LIVE_TESTS.md`, "Kills mid-run"). |
| `validity` | `status` (`ok`, or `rate-limited` or `options-changed`: not a valid score), `client_options_changed` (the guarded client settings that differ from the template or from before the run), paused time, the unresumed wait, rate-limited calls and the agent's outcome. |
| `usage` | Cost, tokens and the counts of the trace and records. `null` for a human. |
| `code` | What the agent's code did: executions, programs, reruns, time running programs against time in a turn and idle, game requests and plumbing errors, AI calls, papercuts (`LIVE_TESTS.md`, "Code metrics"). Only for an agent, and not in records from before it. It stays out of the Harbor export. |
| `recordings` | The summaries of the server's telemetry and of the client frames. |
| `description` | The trial description: what the attempt was played under, fixed before it started. It is written to `description.json` beside the record, with the task: the evaluator's part before the contestant starts, and again with the agent's part once the agent's manifest is read, which the runtime writes before it first asks anything of the game. An attempt cut short keeps it; the record copies the last one. `set`; `server`, Paper's version and the telemetry plugin's release and jar sha256, as the running server reports them in `/lamo run status`; `client`, the machine it renders on (the host of the set's `MC_CLIENT_SSH`, else the evaluator's), and the Minecraft version, the mod's release and jar sha256, renderer, FOV and brightness (`gamma`) of the bridge's `/health` and the source frame size; `agent`, from the manifest the runtime writes before the agent acts, read once when it appears: the sandbox image's id (`image_id`, podman's digest of its config), the broker `protocol` the agent's code spoke (a new one changes what observations carry, so runs of different protocols do not compare; a description from before the field has none and compares only with others from before it, and a manifest without it makes it `null`, which is unknown), models, main model, tools and those disabled, limits (`resources`), the rate-limit pause policy, switches, `knowledge` (the sha256 of the files a seed put in the agent's `/work/docs` and `/work/code`, `null` inside it when no seed was given; a description that predates the field has none, which is unknown) and flags, or `null` for a human, and `agent_manifest`, the path and sha256 of the manifest bytes it was read from (not compared); `verifier`, a version of how the evaluator scores (`early_game.VERIFIER`, or the reach task's with its stall bound); `interventions`, the planned messages and kill, only when there is a plan; and `restoration`, how the arena is put back, or for a bench run the template the task world was copied from (`world-template`, with its name, seed and sha256). A field nothing reported is `null`, never a default. Absent in backfilled records and records from before it. |
| `files`, `evaluator_files` | Paths relative to the run directory of the result, the agent's manifest, trace, conversation, session, bash records, blobs, papercut log, rate-limit log and workspace copy, and the client frames' index, for each that exists; and the names of everything in the evaluator's run directory. |

Version identity is canonical: every number is hashed as a float, so a cap of 300 and 300.0 are one task version, and maps are hashed with sorted keys, so model tables or switches in another order are one setting. A digest is the first 12 hex digits of the sha256 of Python's `json.dumps` text of that value; `@lamo/liveeval/run-record` writes that text (`canonical`), so runs recorded by the Python evaluator keep their digests. Two runs played under the same conditions when their trial descriptions hash alike (`run_record.comparison`). A run whose description is missing or has a `null` field (a client that did not report its FOV, a human's own client, an agent that wrote no manifest) compares with no other run.

The description was added to version 1 rather than making a version 2: no field changed its meaning, a reader that does not know it reads the rest as before, and a record without it reads as unknown conditions.

## Harbor export

`bun run liveeval export-harbor` (`liveeval/src/harbor-export.ts`) writes run records as a [Harbor](https://github.com/harbor-framework/harbor) job directory, so Harbor's viewer and other readers of its format can read them. `run.json` stays the authority. The job directory has `config.json` (Harbor's `JobConfig`), `result.json` (its `JobResult`, without the trial results, as Harbor writes it while a job runs) and one directory per run, named by the run id, with:

- `config.json` and `result.json`: Harbor's `TrialConfig` and `TrialResult`.
- `agent/`: empty, unless `--include-raw` copies the agent's manifest, trace, conversation, papercut log and rate-limit log there. `--include-raw` also shows the free text below in full. None of that is covered by the allow-list, so the export only scrubs it: read it before it leaves the machine.
- `verifier/reward.json`: the rewards, for a valid scored run; `verifier/test-stdout.txt`: the record's `verifier` and `validity` sections, for a scored run.
- `artifacts/record.json`: the fields of the record that the export carries (`exported`), listed in `artifacts/manifest.json`.

An export may leave this machine, so it names no host, address, user or absolute host path. It is built from an allow-list: `exported` takes each field of the record by name, and a field the record gains later stays out until it is added there. From maps whose keys the record does not fix (switches, limits, milestones, model-call counts) it keeps only entries with a plain name and a number, flag or null. Text a person or program wrote shows only in a reduced form: a failure's type with a fixed message in place of its own; of the agent's flags, only those of a closed list (`--model`, `--disable-tool`, `--max-pause-minutes`, `--seconds`) with values of the expected form; a label other than `programming` or `human` as `label-` and the first 8 hex digits of its sha256, in the run id too; an agent outcome outside `time`, `finished`, `stopped`, `rate-limited` and `idle` as `other`. `--include-raw` shows that text in full. As a second layer, every file it writes or copies has each absolute host path cut to its last part, and each IPv4 address other than loopback, each IPv6 address, each host name in a `.local`, `.lan` or tailnet domain, each host this machine or any set's settings name (`_HOST`, `_NODE` and `_SSH` keys) and this user's name replaced (`scrubber`). Patterns cannot find every private word in free text, which is why the text itself stays out by default. Paths in Harbor's fields (`trial_uri`, `trials_dir`, `jobs_dir`) are relative to the jobs directory.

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

## Retention

Keep run directories, session stores and frames unchanged. `logs/agent/` holds earlier step logs and results; `logs/runs/legacy-*/` holds runs exported from the earlier harness stores. The controller agent's archive and index tools are available at tag `controller-agent-final` for reading earlier exported or packed runs. Programming-agent records and evaluator files remain separate, and neither is automatically removed.
