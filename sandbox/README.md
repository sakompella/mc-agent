# sandbox

Where agent-written code runs, and the one process it may talk to (`docs/PROGRAMMING_AGENT.md`, ADR-0045): a launcher, a broker that drives the game for the run's programs, a pinned seccomp profile, the runtime that runs the REPL and jobs through them, and `program run`, which runs one program as one job. AI calls go through the broker and pi-ai, with the route credentials held outside the container. The SDK the programs import is `../mcsdk/`.

It is a package at the repo root because it is runtime plumbing beside `agent-ts/`, not part of the controller agent, and it is TypeScript on bun, so it does not belong in `tools/` (shell and Python).

```
src/seccomp.ts     the hardened seccomp profile, generated from the vendored container-libs profile
src/paths.ts       one helper: whether a path lies inside a directory
src/launcher.ts    the only way to start a sandbox container
src/protocol.ts    the broker's closed request schemas, for the sandbox socket and the runtime socket, and the closed result schemas
src/trace.ts       the run's trace file: one TraceLine per span or event
src/events.ts      bridge polling and the bounded cursor event journal
src/game.ts        the game side of the broker: agent-ts's bridge port and input controller
src/interact.ts    the interact and gui.click kinds: their argument schemas and how the broker sends them
src/control.ts     ownership of control: who may send game input, and the fence moved at each handoff
src/broker.ts      the broker: the two unix sockets, executions, control
src/runtime.ts     the runtime of one run: the run directory, the broker, the REPL and the jobs
src/repl.ts        the REPL: one worker container kept across evaluations
src/jobs.ts        jobs: a container each, their records and how they end
src/program.ts     program run: one job on a new runtime
src/cli.ts         the commands below
seccomp/           pin.json and the vendored upstream profile it pins
probe/probe.py     runs inside a container for the tests and reports what it can do
```

## Commands

Run from `sandbox/`. `bun install` once. On server-box the environment is in `RUNBOOK.md` ("Sandbox on server-box").

```sh
bun src/cli.ts seccomp                # print the hardened profile podman is given
bun src/cli.ts seccomp-pin common/v0.67.2   # repin: vendor that container-libs tag's profile and write the pin
bun src/cli.ts program run --runs-root RUNS --image docker.io/oven/bun:1.4.2-alpine --bridge http://127.0.0.1:8767 --token-file TOKEN [--run-id ID] PROGRAM.ts
bun src/cli.ts launch --workspace-root RUNS --workspace RUN/workspace --docs DOCS --sdk SDK --socket RUN/control/broker.sock --image IMAGE -- COMMAND...
bun src/cli.ts load IMAGE.tar         # put the images of a podman save tarball into the launcher's store
bun run check                         # tsc
bun test --timeout 60000              # properties, the broker on a real socket, and a real container
```

`RUN` is one run's directory and `RUNS` the one directory that holds the runs. `bun install` in `../agent-ts` too: the broker imports its code (below).

## program run

`program run` makes `RUNS/ID` (ID defaults to `YYYYMMDD-HHMMSS-program`, local time) with three parts, each mode 0700:

- `workspace/`, the only part mounted read-write; the program is copied there as `program.ts`;
- `control/`, never mounted: `broker.sock`, `runtime.sock` and `trace.jsonl`;
- `records/`: `records/sdk/` is a copy of `../mcsdk` (mode 0755 and 0644, since the container user is another uid), the SDK the run used, mounted read-only as the SDK and as the docs; `records/jobs/JOB.json`, each job's record; `records/blobs/SHA256`, the bodies the records name.

The bridge port takes a native mod session with a 1000 ms lease and renews it every 300 ms, including while the broker is idle. Transient renewal failures retry within the remaining lease. Losing the lease reports `control_lost`; it never takes control again. If the broker dies, the mod releases input by the lease expiry on its next tick. Normal shutdown releases the session. Mods without `/control/status` use the bridge port's legacy emulation.

It then takes the game's control session through the bridge at `--bridge` with the token in `--token-file`, starts the broker, registers one execution on the runtime socket, and runs `bun run /work/program.ts` in a container with the execution's token. When the program exits it ends the execution, which releases any key still held, stops the broker and exits with the program's status. SIGINT or SIGTERM stops the container. The image needs bun; until #69 builds one with nix, load the official one: `podman pull docker.io/oven/bun:1.4.2-alpine && podman save --output bun.tar docker.io/oven/bun:1.4.2-alpine && bun src/cli.ts load bun.tar`.

It then takes the game's control session through the bridge at `--bridge` with the token in `--token-file`, starts the runtime (below) and runs the program as one job that takes control. When the job ends it prints the job's stdout and stderr, stops the runtime and exits with the program's status. SIGINT or SIGTERM cancels the job. The image needs bun; until #69 builds one with nix, load the official one: `podman pull docker.io/oven/bun:1.4.2-alpine && podman save --output bun.tar docker.io/oven/bun:1.4.2-alpine && bun src/cli.ts load bun.tar`.

Keep the workspace and `control/` apart: only the workspace is mounted, so the trace file and the sockets stay out of the container. The trace file is opened once with `O_NOFOLLOW` (a symlink at that path is refused) and written through that descriptor, and one inside the workspace is refused. The broker makes the sandbox socket mode 0666 (the container user is a different uid on the host) and the runtime socket 0600, and refuses to start unless their directory is closed to group and others.

## The runtime

`startRuntime` (`src/runtime.ts`) makes the run's directory, takes the game's control session, starts the broker, and gives back the REPL and the jobs of the run. Each runs in a sandbox container of its own, as an execution of its own, through the one broker and the one workspace. The runtime alone grants and revokes control, on the runtime socket; nothing holds control until it does.

- `repl.eval({code, timeoutMs, takeControl, supersede})` runs TypeScript in one worker (`mcsdk/src/repl-worker.ts`) that is started at the first evaluation and kept, so what an evaluation declares stays for the next. `await` and `import` work, and imports resolve as from a file in `/work`. It answers with the SDK's `EvalResult`: `ok`, `result` (the last expression's value as JSON), `logs`, `error` (`exception`, `timeout`, `cancelled`, `superseded` or `unserializable-result`), `elapsedMs` and `activeActions`, the game actions still in flight. One evaluation runs at a time: another is refused unless it supersedes the running one. `takeControl` gives the REPL control for the evaluation and preempts a job that holds it.
- An evaluation that times out, is cancelled or is superseded is answered at once, and the REPL's control is revoked first, so none of its input applies after. Its code may run on without control. If the worker then does not answer a ping within a second, it is killed, and the next evaluation starts a new one, with no state; the result says so.
- `program.run({program, args, takeControl, timeLimitMs, startedBy})` starts a job and answers with its id as soon as the broker knows it. `program` is a `.ts` path in the workspace. The job runs `mcsdk/src/job-runner.ts`, which reads the program once, reports that text on its first line of stdout and runs exactly those bytes, with `args` as JSON in `process.argv[2]`. `program.status(job)` gives the record with the output and log lines so far; `program.cancel(job, "cancel" | "preempt")` ends it and answers with the final record.
- A job ends in one state: `finished` (exit 0), `failed` (another exit code, or no container), `crashed` (a signal), `cancelled`, `preempted` (another execution took control, or `program.cancel` with `preempt`) or `timed-out` (past `timeLimitMs`). To end a job the runtime revokes its control first, then sends SIGTERM, and kills the container after one second. The SDK's job runner exits on SIGTERM; a program that ignores it is killed.
- A job's record (`JobRecord` in `src/jobs.ts`) names its run, the span that started it, the program, `sourceHash` (the sha256 of the source that ran), its arguments, state, times, exit, end reason, each span of time it held control (UTC), and its stdout, stderr and log lines as blobs. Stdout and stderr keep their first million characters and note how many more were dropped.

The host never reads the workspace: the source comes from the job itself, since a file there may be a symlink the program planted.

## The launcher

`launch` runs `podman run` with fixed flags and nothing else varies but the workspace, the docs, the broker socket, the image and the command:

`--log-level=error` (podman's own, before `run`; it keeps podman's warnings out of the program's stderr), then `--rm --network none --cap-drop all --security-opt no-new-privileges --read-only --user 1000:1000 --userns host --pid private --ipc private --uts private --cgroupns private --http-proxy=false --pull=never --no-hosts --passwd=false --no-healthcheck --systemd=false --log-driver=none --security-opt seccomp=<generated profile>`, a fresh `--name lamo-sandbox-<16 hex digits>`, `--interactive` for a container whose stdin stays open (the REPL), the workspace at `/work` (read-write; podman recursively chowns it to the container user at start), the SDK documentation at `/docs` and the SDK at `/node_modules/mcsdk` (both read-only; each host directory and its files must be readable by other users, since the container user is a different uid), the broker socket at `/run/broker.sock` (`--socket` must name a unix socket itself, not a symlink or another kind of file) and, for a program, its execution token in `MCSDK_TOKEN`. Bun resolves a bare import by looking for `node_modules` in each directory up to the root, so `import { mcsdk } from "mcsdk"` in `/work` finds `/node_modules/mcsdk`. The command follows the image, so no argument of it is read as a podman option. The image must already be in the launcher's own store (below): the launcher never pulls, so a launch neither reaches a registry nor depends on registry or signature-policy settings. `load` puts an image there from a tarball: `podman pull IMAGE && podman save --output IMAGE.tar IMAGE && bun src/cli.ts load IMAGE.tar`. `--no-hosts` and `--passwd=false` keep the host's `/etc/hosts` entries, its address and the host user's name and home out of the container's `/etc`; the image's files stay as they are, and the process gets no host home path: `HOME` is empty unless the image sets one. `--no-healthcheck` ignores an image's `HEALTHCHECK`, for which podman would otherwise add a systemd timer on the host, or fail to start the container where there is no systemd user session. `--systemd=false` keeps podman out of systemd mode, which it would otherwise pick for a command named `systemd` or at `/sbin/init` and which mounts the cgroup filesystem read-write. `--log-driver=none` sends what the program prints only to the launcher's stdout and stderr; podman's default driver on a systemd host also copies it into the system journal. Podman's own events (container created, started, removed, with image and name) still go to its event log. A signal sent to the podman process reaches the program, which ignores it unless it set a handler, since it is the container's first process; so the launcher kills a container by its name (`podman kill --signal KILL`).

The namespaces are set on the command line. In rootless podman `--userns host` is the user's own user namespace: container root is the host user and every other uid is subordinate, which is why the process runs as 1000. That namespace belongs to podman's pause process, so before each launch the launcher reads its uid and gid maps with `podman unshare cat /proc/self/uid_map` (and `gid_map`), in its own environment, and refuses unless container uid and gid 1000 map into the user's ranges in `/etc/subuid` and `/etc/subgid` and not onto the user's own uid or gid.

The `chown` makes podman change the owner of everything in the workspace, so `--workspace` is accepted only as an existing directory strictly below `--workspace-root`, reached through no symlink. A typo such as `--workspace ~` is refused before anything runs. Podman does not follow symlinks inside the workspace when it changes owners.

It starts nothing unless the podman it would use runs containers itself and rootless. It refuses when `CONTAINER_HOST` names the rootful socket (`/run/podman/podman.sock`, in any spelling of the path), as a loud sign that the caller is set up wrongly, although podman never sees that variable. It also refuses when `podman info`, run with the launcher's configuration, says podman is remote or rootful, as it always is with a podman machine on a Mac. It does not stop a host user in the `podman` group from calling the rootful socket by hand; that is root, and closing it is a host change (remove the user from the group or turn the socket off).

The container user's uid maps to a subordinate uid on the host, so the host user reads and removes the workspace with `podman unshare` (`podman unshare cat RUN/workspace/file`).

### podman's configuration

Podman reads only configuration the launcher writes, and keeps its runtime state where the launcher says. The launcher's state directory is `sandbox/.podman/` (ignored by git), beside the code, so no variable of the caller's picks it; the launcher makes it with mode 0700 and refuses to start if it is open to others, someone else's or a symlink. It holds the image store (`storage/`), podman's runtime directory (`run/`, given to podman as `XDG_RUNTIME_DIR`), the runroot (`run/containers`), the container database (`libpod/`) and volumes (`volumes/`). Nothing in it is shared with the user's other podman use, so the store holds only images given to `load`. For each run the launcher makes a private directory in it and writes podman's whole configuration there, and removes it when the container exits:

- `containers.conf`: `hooks_dir`, pointing at an empty `hooks.d` (podman's default is a system directory), and `static_dir` and `volume_path` in the state directory. The database must be the launcher's own, because podman takes the graphroot and runroot its database recorded first over the ones storage.conf names. Everything else is podman's built-in default.
- `storage.conf`: driver `overlay`, and the graphroot and runroot in the state directory.
- `registries.conf` and `mounts.conf`, both empty, and the seccomp profile.

Podman runs with `PATH` from the caller and nothing else of the caller's: `XDG_RUNTIME_DIR` is the state directory's `run/`, and `CONTAINERS_CONF`, `CONTAINERS_STORAGE_CONF`, `CONTAINERS_REGISTRIES_CONF`, `HOME` and `XDG_CONFIG_HOME` all point into that directory. With `CONTAINERS_CONF` set, podman 5.8.9 reads that one containers.conf and none of `/usr/share/containers/containers.conf`, `/etc/containers/containers.conf`, the `containers.conf.d` and `containers.rootless.conf*` drop-ins or the user's own files (`systemConfigs` in container-libs `common/v0.67.2`). So no containers.conf can add volumes, devices, variables, annotations or hooks, or pick another runtime, and `PODMAN_USERNS`, `CONTAINERS_CONF_OVERRIDE`, `CONTAINER_HOST`, `CONTAINER_CONNECTION` and proxy variables, credentials included, reach neither podman nor the container. With `HOME` and `XDG_CONFIG_HOME` in the directory there is no user `mounts.conf`, `policy.json` or short-name alias file to find. The global flag `--default-mounts-file` (hidden from podman's help; containers.conf cannot set it) names the empty mounts.conf, so `/etc/containers/mounts.conf` and `/usr/share/containers/mounts.conf` add nothing either. The launcher refuses to start when `podman info`, run the same way, reports a storage.conf, a graphroot or a runroot other than its own, or when the graphroot or the runroot is a symlink, someone else's or writable by group or others. A state directory made before the store moved into it (until 2026-10-23) has a database that names the user's usual store, so the launcher refuses it. Start a new one: `kill $(cat sandbox/.podman/run/libpod/tmp/pause.pid); podman unshare rm -rf sandbox/.podman`, then `load` the image again.

What podman 5.8.9 still reads outside that directory, as an strace of `podman info` and `podman run` under the launcher shows, all of it root's or the trusted `PATH`:

- `/etc/containers/registries.conf.d/`, drop-ins beside the empty registries.conf. They only map image names to registries.
- `/etc/containers/policy.json`, the signature policy, which matters only when pulling, and `/etc/containers/podman_preexec_hooks.txt`, checked and absent here.
- `/etc/containers/podman-machine`, and the default `seccomp.json` in `/etc/containers` and `/usr/share/containers`, which the launcher's profile replaces.
- `/etc/subuid` and `/etc/subgid`, the subordinate ranges, and the conmon and crun paths built into podman (on NixOS a wrapper in the podman package).
- Other runtimes and helpers (`crun-vm`, `crun-wasm`, `kata`, `runsc`, `youki`, `slirp4netns`), looked up in every `PATH` entry.

`/etc/containers/storage.conf` is not read: with `CONTAINERS_STORAGE_CONF` set, podman reads that file alone (`storage/types/options.go` in container-libs `common/v0.67.2`). A user who can change root's files is root already, so none of these lets the caller's settings reach the container.

### What else reaches the container, checked

- The image is the caller's choice and must stay so; agent code must never pick it. Use a full reference: with an empty registries.conf a short name can still match a local image such as a `localhost/` tag. Checked with podman 5.8.9: an image annotation (`run.oci.keep_original_groups=1`) does not reach crun, while the same annotation on the command line does; an image's `io.containers.capabilities` label adds nothing under `--cap-drop all`; an image's `VOLUME` becomes an anonymous volume in the store, removed with the container.
- The program can leave symlinks, FIFOs and setuid files in the workspace. None of them does anything on the host by itself, but host code that reads the workspace must not follow symlinks or open FIFOs blindly. `podman unshare` makes the host user root of the user namespace, so `podman unshare cat` through a planted symlink reads host files as the host user.
- The broker socket is a bind mount of one file. The program can connect but cannot change, replace or remove it (it is not the owner, and the file is a mount point). How many connections and log lines it may make is not limited yet.
- `PATH` comes from the caller, which is trusted host code, and picks the podman binary. Podman joins the user namespace of the pause process whose pid is in its runtime directory; that directory is the launcher's own, so a pause process planted under the caller's `XDG_RUNTIME_DIR` is never joined, and one planted in the launcher's state makes it refuse (see above). A process of the same user could still swap the pause process between that check and `podman run`; the container tests check the maps again from inside.
- The store is the launcher's, in its 0700 state directory, so no caller variable names it and another user cannot reach it. Anything running as the host user can still change it, as it can change the launcher's code; that is the caller's trust, not the program's. Before the move, a caller's `XDG_DATA_HOME` could name a crafted store whose layer was a symlink to a host directory, and the container read it; that store is now ignored, and one linked in as `storage/` or recorded in the database is refused.
- Disk and memory: the workspace and the tmpfs mounts (`/tmp`, `/run`, `/var/tmp`, `/dev/shm`) are not limited (see "Not done").

## The seccomp profile

podman's default profile allows `unshare`, `mount` and `clone` with namespace flags, so a container could make a user and mount namespace. `seccomp.ts` removes `unshare`, `setns`, the mount family (`mount`, `umount`, `umount2`, `pivot_root`, `fsopen`, `fsmount`, `fsconfig`, `fspick`, `move_mount`, `open_tree`, `mount_setattr`), allows `clone` only when its flags carry no namespace bit (mask `0x7E020080`), and makes `clone3` return `ENOSYS`, so libc falls back to `clone`. The default action stays `ENOSYS`.

The input is `seccomp/upstream.json`, vendored from the container-libs tag `common/v0.67.2` (commit and sha256 in `seccomp/pin.json`). That is the release podman 5.8.9, the one installed on server-box, builds against (`go.podman.io/common v0.67.2` in podman's `go.mod`). The launcher checks the file against the pinned sha256 on every launch, and the generator is a pure function of it, so the profile is the same bytes every time. To move to another tag, find the common version of the new podman's `go.mod`, run `seccomp-pin common/vX.Y.Z`, read the diff of `upstream.json`, and run the tests. `seccomp-pin` refuses a name that is not a tag and fetches the file by the commit the tag names.

containers/common moved to containers/container-libs (`go.podman.io/common`), which GitHub now serves as podman-container-tools/container-libs; the pin records that name. Its profile differs from the old repo's last release `v0.64.2` in its `socket` rules.

The `clone` rule reads the flags from argument 0, as on x86_64 and aarch64. Do not use the profile on s390x.

## The broker

One broker per run, started by the runtime. It is the only bridge client of its set: it drives the game through agent-ts's `BridgePort` and `InputController` (`src/game.ts`), so leases, fences and command ids are the controller agent's, and the broker, not the program, renews a hold. A program that dies leaves no key held past one lease: the broker releases its keys when its connection closes, and every hold carries the mod's `hold_ms`, so the mod lets go even if the broker dies too.

The broker imports agent-ts's modules by relative path (`../../agent-ts/src/...`). The repo is one context, not a workspace of published packages (`AGENTS.md`), so a relative import keeps one copy of agent-ts's code, type-checked under the sandbox's `tsc`, with no package, link or build step to keep in step. The imported modules resolve their own dependencies from `agent-ts/node_modules`, which is why agent-ts needs `bun install` first. The SDK's types come from `../mcsdk/src/types.ts` the same way, and `protocol.ts` fails to compile when its schemas and those types drift apart.

One JSON object per line in, one per line out, on each socket. A request has a string `id` (1 to 64 characters) and a `kind`; a line is at most 65536 characters, and the broker hangs up on a longer one. A response is `{id, ok: true, result}` or `{id, ok: false, error: {code, message, field?}}`; `field` is a JSON pointer into the request, for `bad-request` and `read-off`.

The runtime socket (`control/runtime.sock`, 0600, never mounted):

| Kind | Request | Result |
|---|---|---|
| `execution.register` | `{id, kind}` | `{execution, token}`: a new execution and its one-use token. It does not hold control |
| `execution.end` | `{id, kind, execution}` | `{ended: true}`. Its connections get `execution-ended` and are closed, and its control, if it held it, is revoked |
| `control.grant` | `{id, kind, execution}` | `{previous}`: the execution that held control before, or null. The fence moves, so its input in flight is refused and its keys are released |
| `control.revoke` | `{id, kind, execution}` | `{revoked}`: whether it held control. If it did, the fence moves and no execution holds control |

The sandbox socket (`/run/broker.sock` in the container). A connection answers only `ping` until `hello` binds it to an execution; every later request is that execution's. Only the execution holding control, the one the runtime last granted it to, may send a game action (`move`, `look`, `interact`, `gui.click`, `say`, `stop`); the others get `no-control`. Control goes when it is granted to another, revoked, the execution ends or its connection closes. `control.grant` and `control.revoke` move the holder before they wait for anything, so of two handoffs in flight the later one holds.

| Kind | Request | Result |
|---|---|---|
| `ping` | `{}` | `{pong: true}` |
| `hello` | `{token}` | `{run, execution, protocol: 1}` |
| `observe` | `{reads?}` | the SDK's `Observation`, with an open menu's slots by group and the carried stack. Any helper read is refused `read-off`; a client with no frame `client-gone` |
| `move` | `{forward, strafe, gait?, jump?, durationMs}` | the SDK's `Outcome<Applied>`, when the hold ends |
| `look` | `{yaw, pitch}` | `Outcome<Applied>`, when the client applied it |
| `interact` | `{input}`: `{click}`, `{hold, durationMs}` or `{key}` | `Outcome<Applied>`: a click or key when the client applied it, a hold when it ends |
| `gui.click` | `{target, button?, shift?, screen}`: `target` is `{group, index}` or `{x, y}` | `Outcome<Applied>`, when the client applied it. The broker reads the newest frame: a screen id other than `screen` is `StaleScreen`, a slot it does not show `BadArgument`; otherwise the click goes out as chosen on that frame, and the mod refuses it (`StaleScreen`) if another screen opened since |
| `say` | `{text}` | `Outcome<Applied>` |
| `stop` | `{}` | `Outcome<Applied>`, when the release is applied. It moves the fence, so input in flight is refused |
| `events.read` | `{cursor, waitMs?}`: cursor starts at 0; null returns only the head, wait is 0 to 5000 ms | `{cursor, events}`: bounded, sequence-ordered journal with dropped-range gaps |
| `control.status` | `{}` | `{held}`: whether this execution holds control |
| `log` | `{event, fields?}`: `event` is `[a-z][a-z0-9_.-]{0,63}`, `fields` at most 32 string, number, boolean or null values | `{span}`: the span of its trace line |

The arguments and results are the SDK's (`../mcsdk/README.md`). A game action the bridge refused, or whose application is unknown, is not a refusal: it is an `Outcome` with a plumbing error. AI calls are described under "AI routes" below. Their request kinds are `llm.generate` and `decision.query`, with the arguments from the SDK.

Error codes: `bad-json`, `bad-request` (the schema failed, including any extra property), `unknown-kind`, `too-large`, `not-bound`, `execution-ended`, `no-control`, `read-off`, `unknown-alias`, `unknown-frame`, `spend-cap`, `busy`, `model-error`, `client-gone` and `trace-failed` (a `log` whose line could not be written).

Every request and its answer, refusals included, is one line of `control/trace.jsonl` (mode 0600) in the `TraceLine` shape of #77: `{run, execution, span, parent, kind, name, start, end, status, attrs}`. A request of an execution hangs under the execution's span, whose own line (`kind: "execution"`) is written when it ends. A game action's `attrs` hold its arguments and its receipt (`command`, `appliedAt`, `ended`) or its error kind; an observation's the frame it named. The tokens are in no line.

The set is closed. The broker offers no request that starts a process or a container, and it must not import one. Only the launcher starts containers. To add a kind, add its schema to `protocol.ts`, its result to `SandboxResults` or `RuntimeResults`, and a case to the broker's `answer` or `answerRuntime`; the compiler flags a missing case or result.

Not yet limited: how much a program can log, and how many connections it opens. Those quotas belong with the runtime's per-run limits.

## Tests

`test/seccomp.test.ts` and `test/launcher.test.ts` are Hegel properties and need no podman. `test/broker.test.ts` runs the broker on real sockets in a temp directory against agent-ts's game simulator (`GameSim`, in real time) and plays through the SDK itself (`mcsdk/src/client.ts`): binding, observe and a helper read that is off, a move holding forward, strafe and sprint, bad arguments, look and say, a move replaced and one stopped, no control until a grant and `control.status` saying who holds it, a grant preempting the holder and naming it, a revoke releasing the keys at once, grants in flight at once leaving control with the last one sent (a Hegel property over their timing), a broker that cannot be reached coming back as `ClientGone`, a connection that dies mid-move letting go of the keys within one lease, an ended execution's connection closed, a line too large refused with one trace line that does not hold it, and the trace's ids. A Hegel property sends random moves, looks, says and stops at once and checks that every result fits its closed schema, so none carries a field such as distance or facing. `test/events.test.ts` checks cursor reads, chat drops and restarts, screen and HUD changes, control handoffs, async iteration and `waitFor` through real broker sockets. Its Hegel property checks retained event ordering and exact dropped ranges. `test/interact.test.ts` plays `interact` and `gui.click` against the simulator: the inventory key opening the player's menu with a new screen id and its slots by group, taps for each button and key, a held attack renewed over several leases, a held button and a move replacing each other, slot clicks reaching the menu index of their group and index, a click on a screen that is gone coming back `StaleScreen` (a Hegel property over when the screen changes), bad arguments, `NoControl`, and every result fitting its closed schema. `test/runtime.test.ts` runs the runtime against the simulator with each container's command run as a host process instead (the `launch` option), so it needs no podman: REPL state across evaluations, its results, refusal and supersede, a timeout that revokes control at once and keeps the state, a stuck worker killed and restarted; jobs that finish with their exact source, stdout and arguments kept, that fail, crash or time out, that get `NoControl` without control, that are preempted by a job or an evaluation taking control with their keys released at once, and a cancel that revokes control before it ends a job that ignores SIGTERM. A Hegel property runs, cancels, preempts and kills jobs that walk and ignore SIGTERM in any order and checks that no input of a job applies after its control was revoked and that its keys go within one lease. `test/program.test.ts` runs the runtime with the simulator and real containers from the bun image: `program run` runs a program that imports `mcsdk`, observes, looks, walks and says a line, and each input is applied and traced under its job; a program opens the inventory, clicks a log into the 2x2 grid and the result by their groups and closes it; a program that exits mid-move lets go of the keys within one lease; a REPL evaluation observes and writes programs to the workspace, a job runs one with its source hash kept, and cancel kills a job that ignores SIGTERM. It skips (`SKIPPED program container tests: ...`) when podman is missing or `docker.io/oven/bun:1.4.2-alpine` (or `LAMO_SANDBOX_BUN_IMAGE`) is not in the launcher's store. `test/sandbox.test.ts` starts the broker and a container through the launcher's command and reads what `probe/probe.py` saw from inside: ping works, an unknown kind is refused, a log before `hello` is refused and its refusal reaches the trace file, only loopback exists and neither the host's loopback nor an outside address answers, every denied call and every namespace flag of `clone` fails with `ENOSYS` (one case each) while threads and subprocesses work, the program is not root, its uid and gid 1000 map to subordinate host ids, and it has no capabilities in any set (inheritable, permitted, effective, bounding, ambient), the root is read-only, the workspace is writable, the docs can be read but not written or removed, and the only host files mounted are the workspace, the docs, the SDK (read-only), the broker socket and what podman itself makes. A second container starts with `PODMAN_USERNS=keep-id`, proxy variables with credentials, a `CONTAINER_HOST`, a `containers.conf` that asks for host namespaces and an `XDG_RUNTIME_DIR` holding a planted pause process, whose namespace maps uid 1000 onto the host user, in the caller's environment, and its uid still maps to a subordinate uid, no proxy variable reaches it, and its pids, hostname and cgroup are its own. A pause process planted the same way in a state directory given to the launcher makes it refuse, and so does one that maps only gid 1000 onto the host user's group. So does a state directory owned by a subordinate uid. A crafted store with a layer that is a symlink to a host directory is not used when the caller's `XDG_DATA_HOME` names it, and the launcher refuses it as its `storage/` or recorded in its database. A graphroot or runroot that group and others can write makes it refuse too. `load` puts an image from a tarball into a new state's store. Two more start with a hostile configuration, once through the caller's `HOME` and `XDG_CONFIG_HOME` and once through `CONTAINERS_CONF` and `CONTAINERS_CONF_OVERRIDE`: a containers.conf with a host volume, a variable, a device, the annotation that keeps the host user's groups and a hooks directory whose hook writes a file on the host, and a user mounts.conf. None of it shows inside, and the hook never runs. One more container is started from an image built with a `HEALTHCHECK`, and one with a command named `systemd`; both start, and the cgroup filesystem stays read-only. The container's `/etc/hosts` and `/etc/passwd` name neither the host nor its user, what the probe prints is not in the host's journal, and a launch with an image not in the store fails without contacting the registry. `test/seccomp.test.ts` holds the denied list and the clone flags literally, so dropping one fails a test.

That last file skips with a message (`SKIPPED sandbox container tests: ...`) only when podman is not on `PATH` or the image is not in the launcher's store. When the launcher refuses the podman it finds, the tests fail, starting with "the launcher accepts this host's podman", which prints the refusal. The image is `docker.io/library/python:3.13-alpine`, or `LAMO_SANDBOX_TEST_IMAGE`; pull it once with `podman pull`, then `podman save` it and `load` it. The tests make other states in `TMPDIR`; each gets its own store and pause process, and the tests remove both.

## AI routes

`program run --ai-config FILE` enables `llm.generate` and `decision.query`. FILE is host-side JSON with one `aliases` table, plus optional `spendUsd`, `callsPerRun` and `callsPerExecution`. Each alias names `{ "route": "claude" | "gpt" | "openrouter-decider", "model": "upstream-id" }`. Claude and GPT use the endpoints in `ANTHROPIC_BASE_URL`/`ANTHROPIC_API_KEY` and `OPENAI_BASE_URL`/`OPENAI_API_KEY`. Decision models use OpenRouter and `OPENROUTER_API_KEY`. Set these on the host before starting the CLI, for example with Bun's `--env-file`. No credential is mounted or passed to a container.

The run records its model table and effective limits in `records/ai.json`. Paid spend defaults to $5, with four model calls per run and two per execution in flight. Configured call limits may lower, but not raise, these maxima. A refusal does not queue a call. Paid cost comes from the provider's reported usage, including malformed answers when usage is available. Missing cost is counted as $0. Paid calls settle one at a time, so spend cannot cross the cap by more than one answer. A paid call while one is in flight gets `busy`.

Each AI call is a `model-call` trace span with alias, route, model, latency, tokens, cost and request/answer blob hashes. Bodies and frame bytes are saved by hash under `records/blobs/`. Provider error bodies are never returned or traced. Known route keys are removed from model text and blobs. HTTP 429 and 529 receive at most one retry, only with a wait of at most two seconds. `httpStatuses` records every HTTP attempt, including retries and failed calls. Decision adapter retries are disabled for broker calls.

`test/ai.test.ts` drives the SDK over real broker sockets against a local scripted HTTP service. It covers text, schema answers, frame references, decisions, paid spend, zero-priced calls after the paid cap, both concurrency caps and visible bounded retries. It makes no paid call.

## Not done

CPU and memory limits for runaway programs are untested (server-box has no systemd user session, so podman falls back to cgroupfs). The main loop, `reflex.run` and `mind.fork` are the next tickets (#86, #87).
