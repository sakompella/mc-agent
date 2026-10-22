# sandbox

Where agent-written code will run, and the one process it may talk to. This is the first slice of the programming agent (`docs/PROGRAMMING_AGENT.md`, ADR-0045): a launcher, a broker and a pinned seccomp profile. Nothing here talks to the game or to a model yet.

It is a package at the repo root because it is runtime plumbing beside `agent-ts/`, not part of today's agent, and it is TypeScript on bun, so it does not belong in `tools/` (shell and Python).

```
src/seccomp.ts     the hardened seccomp profile, generated from the vendored containers/common profile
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
bun src/cli.ts seccomp-pin v0.64.2    # repin: vendor that containers/common tag's profile and write the pin
bun src/cli.ts broker --socket RUN/control/broker.sock --trace RUN/control/trace.jsonl [--run-id ID]
bun src/cli.ts launch --workspace RUN/workspace --socket RUN/control/broker.sock --image IMAGE -- COMMAND...
bun run check                         # tsc
bun test --timeout 60000              # properties, the broker on a real socket, and a real container
```

`RUN` is one run's directory. Keep the workspace and `control/` apart: only the workspace is mounted, so the trace file and the socket's directory stay out of the container. The broker makes the socket mode 0666 (the container user is a different uid on the host) and refuses to start unless its directory is closed to group and others.

## The launcher

`launch` runs `podman run` with fixed flags and nothing else varies but the workspace, the broker socket, the image and the command:

`--rm --network none --cap-drop all --security-opt no-new-privileges --read-only --user 1000:1000 --security-opt seccomp=<generated profile>`, the workspace at `/work` (read-write; podman recursively chowns it to the container user at start), and the broker socket at `/run/broker.sock`. The command follows the image, so no argument of it is read as a podman option.

It starts nothing unless the podman it would use runs containers itself and rootless. It refuses when `CONTAINER_HOST` names the rootful socket (`/run/podman/podman.sock`, in any spelling of the path), and when `podman info` says podman is remote or rootful, which also covers `CONTAINER_CONNECTION` and default connections. It does not stop a host user in the `podman` group from calling the rootful socket by hand; that is root, and closing it is a host change (remove the user from the group or turn the socket off).

The container user's uid maps to a subordinate uid on the host, so the host user reads and removes the workspace with `podman unshare` (`podman unshare cat RUN/workspace/file`).

## The seccomp profile

podman's default profile allows `unshare`, `mount` and `clone` with namespace flags, so a container could make a user and mount namespace. `seccomp.ts` removes `unshare`, `setns`, the mount family (`mount`, `umount`, `umount2`, `pivot_root`, `fsopen`, `fsmount`, `fsconfig`, `fspick`, `move_mount`, `open_tree`, `mount_setattr`), allows `clone` only when its flags carry no namespace bit (mask `0x7E020080`), and makes `clone3` return `ENOSYS`, so libc falls back to `clone`. The default action stays `ENOSYS`.

The input is `seccomp/upstream.json`, vendored from containers/common `v0.64.2`, the newest release on GitHub (published 2025-09-03; commit and sha256 in `seccomp/pin.json`). The launcher checks the file against the pinned sha256 on every launch, and the generator is a pure function of it, so the profile is the same bytes every time. To move to another tag, run `seccomp-pin TAG`, read the diff of `upstream.json`, and run the tests.

containers/common has moved to containers/container-libs (`go.podman.io/common`); its last release is `v0.64.2` and `main` equals it for this file. The new repo's profile differs in a few rules (for example it allows `riscv_hwprobe`). Pin it there when a newer syscall is needed.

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

`test/seccomp.test.ts` and `test/launcher.test.ts` are Hegel properties and need no podman. `test/broker.test.ts` runs the broker on a real socket in a temp directory. `test/sandbox.test.ts` starts the broker and a container through the two commands and reads what `probe/probe.py` saw from inside: ping works and an unknown kind is refused, a log reaches the trace file, only loopback exists and neither the host's loopback nor an outside address answers, new user, mount and network namespaces, `clone3` and `mount` fail while threads and subprocesses work, the program is not root and has no capabilities, the root is read-only, the workspace is writable, and the only host files mounted are the workspace, the broker socket and what podman itself makes.

That last file skips with a message (`SKIPPED sandbox container tests: ...`) when podman is not on `PATH`, the launcher would refuse the podman it finds, or the image is not local. The image is `docker.io/library/python:3.13-alpine`, or `LAMO_SANDBOX_TEST_IMAGE`; pull it once with `podman pull`.

## Not done

CPU and memory limits for runaway programs are untested (server-box has no systemd user session, so podman falls back to cgroupfs). The runtime that starts the broker and the launcher per run, the SDK and the real request kinds come next.
