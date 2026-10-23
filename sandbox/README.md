# sandbox

Where agent-written code will run, and the one process it may talk to. This is the first slice of the programming agent (`docs/PROGRAMMING_AGENT.md`, ADR-0045): a launcher, a broker and a pinned seccomp profile. Nothing here talks to the game or to a model yet.

It is a package at the repo root because it is runtime plumbing beside `agent-ts/`, not part of today's agent, and it is TypeScript on bun, so it does not belong in `tools/` (shell and Python).

```
src/seccomp.ts     the hardened seccomp profile, generated from the vendored container-libs profile
src/paths.ts       one helper: whether a path lies inside a directory
src/launcher.ts    the only way to start a sandbox container
src/protocol.ts    the broker's closed request schema
src/broker.ts      the broker: a unix socket server and the per-run trace file
src/cli.ts         the commands below
seccomp/           pin.json and the vendored upstream profile it pins
probe/probe.py     runs inside a container for the tests and reports what it can do
```

## Commands

Run from `sandbox/`. `bun install` once. On server-box the environment is in `RUNBOOK.md` ("Sandbox on server-box").

```sh
bun src/cli.ts seccomp                # print the hardened profile podman is given
bun src/cli.ts seccomp-pin common/v0.67.2   # repin: vendor that container-libs tag's profile and write the pin
bun src/cli.ts broker --workspace RUN/workspace --socket RUN/control/broker.sock --trace RUN/control/trace.jsonl [--run-id ID]
bun src/cli.ts launch --workspace-root RUNS --workspace RUN/workspace --docs DOCS --socket RUN/control/broker.sock --image IMAGE -- COMMAND...
bun run check                         # tsc
bun test --timeout 60000              # properties, the broker on a real socket, and a real container
```

`RUN` is one run's directory and `RUNS` the one directory that holds the runs. Keep the workspace and `control/` apart: only the workspace is mounted, so the trace file and the socket's directory stay out of the container. The broker is told the workspace and refuses to start when the trace file is inside it. It opens the trace file once with `O_NOFOLLOW` (a symlink at that path is refused) and writes through that descriptor. It makes the socket mode 0666 (the container user is a different uid on the host) and refuses to start unless the socket's directory is closed to group and others.

## The launcher

`launch` runs `podman run` with fixed flags and nothing else varies but the workspace, the docs, the broker socket, the image and the command:

`--rm --network none --cap-drop all --security-opt no-new-privileges --read-only --user 1000:1000 --userns host --pid private --ipc private --uts private --cgroupns private --http-proxy=false --security-opt seccomp=<generated profile>`, the workspace at `/work` (read-write; podman recursively chowns it to the container user at start), the SDK documentation at `/docs` (read-only; the host directory and its files must be readable by other users, since the container user is a different uid) and the broker socket at `/run/broker.sock`. The command follows the image, so no argument of it is read as a podman option.

The namespaces are set on the command line so that nothing in the caller's environment or in `containers.conf` can change them. In rootless podman `--userns host` is the user's own user namespace: container root is the host user and every other uid is subordinate, which is why the process runs as 1000. `PODMAN_USERNS=keep-id` would map uid 1000 to the host user, so podman never sees it: podman gets an environment of only `HOME`, `PATH`, `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME` and `XDG_DATA_HOME` from the caller. That also keeps `CONTAINERS_CONF*`, `CONTAINER_HOST`, `CONTAINER_CONNECTION` and proxy variables, credentials included, out of podman and the container. A `containers.conf` under `XDG_CONFIG_HOME` still applies to what the command line does not set.

The `chown` makes podman change the owner of everything in the workspace, so `--workspace` is accepted only as an existing directory strictly below `--workspace-root`, reached through no symlink. A typo such as `--workspace ~` is refused before anything runs. Podman does not follow symlinks inside the workspace when it changes owners.

It starts nothing unless the podman it would use runs containers itself and rootless. It refuses when `CONTAINER_HOST` names the rootful socket (`/run/podman/podman.sock`, in any spelling of the path), as a loud sign that the caller is set up wrongly, although podman never sees that variable. It also refuses when `podman info`, run with podman's minimal environment, says podman is remote or rootful, as it always is with a podman machine on a Mac. It does not stop a host user in the `podman` group from calling the rootful socket by hand; that is root, and closing it is a host change (remove the user from the group or turn the socket off).

The container user's uid maps to a subordinate uid on the host, so the host user reads and removes the workspace with `podman unshare` (`podman unshare cat RUN/workspace/file`).

## The seccomp profile

podman's default profile allows `unshare`, `mount` and `clone` with namespace flags, so a container could make a user and mount namespace. `seccomp.ts` removes `unshare`, `setns`, the mount family (`mount`, `umount`, `umount2`, `pivot_root`, `fsopen`, `fsmount`, `fsconfig`, `fspick`, `move_mount`, `open_tree`, `mount_setattr`), allows `clone` only when its flags carry no namespace bit (mask `0x7E020080`), and makes `clone3` return `ENOSYS`, so libc falls back to `clone`. The default action stays `ENOSYS`.

The input is `seccomp/upstream.json`, vendored from the container-libs tag `common/v0.67.2` (commit and sha256 in `seccomp/pin.json`). That is the release podman 5.8.9, the one installed on server-box, builds against (`go.podman.io/common v0.67.2` in podman's `go.mod`). The launcher checks the file against the pinned sha256 on every launch, and the generator is a pure function of it, so the profile is the same bytes every time. To move to another tag, find the common version of the new podman's `go.mod`, run `seccomp-pin common/vX.Y.Z`, read the diff of `upstream.json`, and run the tests. `seccomp-pin` refuses a name that is not a tag and fetches the file by the commit the tag names.

containers/common moved to containers/container-libs (`go.podman.io/common`), which GitHub now serves as podman-container-tools/container-libs; the pin records that name. Its profile differs from the old repo's last release `v0.64.2` in its `socket` rules.

The `clone` rule reads the flags from argument 0, as on x86_64 and aarch64. Do not use the profile on s390x.

## The broker

One JSON object per line in, one per line out, on the unix socket. A request has a string `id` (1 to 64 characters) and a `kind`. A response is `{id, ok: true, result}` or `{id, ok: false, error: {code, message}}`.

| Kind | Request | Result |
|---|---|---|
| `ping` | `{id, kind: "ping"}` | `{pong: true}` |
| `log` | `{id, kind: "log", event, fields?}`: `event` is `[a-z][a-z0-9_.-]{0,63}`, `fields` at most 32 string, number, boolean or null values | `{seq}`: the record's number in the run |

A `log` appends `{ts, run, seq, kind: "log", event, fields}` to the trace file (mode 0600). Error codes: `bad-json`, `bad-request` (the schema failed, including any extra property), `unknown-kind` (any kind not in the table), `too-large` (a line over 65536 characters; the broker then hangs up) and `trace-failed`.

The set is closed. The broker offers no request that starts a process or a container, and it must not import one. Only the launcher starts containers. To add a kind, add its schema to `Request` in `protocol.ts`, its result to `Results`, and a case to `answer` in `broker.ts`; the compiler flags a missing case or result.

Not yet limited: how much a program can log. A quota belongs with the runtime's per-run limits.

## Tests

`test/seccomp.test.ts` and `test/launcher.test.ts` are Hegel properties and need no podman. `test/broker.test.ts` runs the broker on a real socket in a temp directory. `test/sandbox.test.ts` starts the broker and a container through the two commands and reads what `probe/probe.py` saw from inside: ping works and an unknown kind is refused, a log reaches the trace file, only loopback exists and neither the host's loopback nor an outside address answers, every denied call and every namespace flag of `clone` fails with `ENOSYS` (one case each) while threads and subprocesses work, the program is not root and has no capabilities, the root is read-only, the workspace is writable, the docs can be read but not written or removed, and the only host files mounted are the workspace, the docs, the broker socket and what podman itself makes. A second container starts with `PODMAN_USERNS=keep-id`, proxy variables with credentials, a `CONTAINER_HOST` and a `containers.conf` that asks for host namespaces in the caller's environment, and its uid still maps to a subordinate uid, no proxy variable reaches it, and its pids and hostname are its own. `test/seccomp.test.ts` holds the denied list and the clone flags literally, so dropping one fails a test.

That last file skips with a message (`SKIPPED sandbox container tests: ...`) when podman is not on `PATH`, the launcher would refuse the podman it finds, or the image is not local. The image is `docker.io/library/python:3.13-alpine`, or `LAMO_SANDBOX_TEST_IMAGE`; pull it once with `podman pull`.

## Not done

CPU and memory limits for runaway programs are untested (server-box has no systemd user session, so podman falls back to cgroupfs). The runtime that starts the broker and the launcher per run, the SDK and the real request kinds come next.
