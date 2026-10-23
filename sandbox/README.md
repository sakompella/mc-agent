# sandbox

Where agent-written code will run, and the one process it may talk to. This is the first slice of the programming agent (`docs/PROGRAMMING_AGENT.md`, ADR-0045): a launcher, a broker and a pinned seccomp profile. Nothing here talks to the game or to a model yet.

It is a package at the repo root because it is runtime plumbing beside `agent-ts/`, not part of the controller agent, and it is TypeScript on bun, so it does not belong in `tools/` (shell and Python).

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
bun src/cli.ts load IMAGE.tar         # put the images of a podman save tarball into the launcher's store
bun run check                         # tsc
bun test --timeout 60000              # properties, the broker on a real socket, and a real container
```

`RUN` is one run's directory and `RUNS` the one directory that holds the runs. Keep the workspace and `control/` apart: only the workspace is mounted, so the trace file and the socket's directory stay out of the container. The broker is told the workspace and refuses to start when the trace file is inside it. It opens the trace file once with `O_NOFOLLOW` (a symlink at that path is refused) and writes through that descriptor. It makes the socket mode 0666 (the container user is a different uid on the host) and refuses to start unless the socket's directory is closed to group and others.

## The launcher

`launch` runs `podman run` with fixed flags and nothing else varies but the workspace, the docs, the broker socket, the image and the command:

`--rm --network none --cap-drop all --security-opt no-new-privileges --read-only --user 1000:1000 --userns host --pid private --ipc private --uts private --cgroupns private --http-proxy=false --pull=never --no-hosts --passwd=false --no-healthcheck --systemd=false --log-driver=none --security-opt seccomp=<generated profile>`, the workspace at `/work` (read-write; podman recursively chowns it to the container user at start), the SDK documentation at `/docs` (read-only; the host directory and its files must be readable by other users, since the container user is a different uid) and the broker socket at `/run/broker.sock` (`--socket` must name a unix socket itself, not a symlink or another kind of file). The command follows the image, so no argument of it is read as a podman option. The image must already be in the launcher's own store (below): the launcher never pulls, so a launch neither reaches a registry nor depends on registry or signature-policy settings. `load` puts an image there from a tarball: `podman pull IMAGE && podman save --output IMAGE.tar IMAGE && bun src/cli.ts load IMAGE.tar`. `--no-hosts` and `--passwd=false` keep the host's `/etc/hosts` entries, its address and the host user's name and home out of the container's `/etc`; the image's files stay as they are, and the process gets no host home path: `HOME` is empty unless the image sets one. `--no-healthcheck` ignores an image's `HEALTHCHECK`, for which podman would otherwise add a systemd timer on the host, or fail to start the container where there is no systemd user session. `--systemd=false` keeps podman out of systemd mode, which it would otherwise pick for a command named `systemd` or at `/sbin/init` and which mounts the cgroup filesystem read-write. `--log-driver=none` sends what the program prints only to the launcher's stdout and stderr; podman's default driver on a systemd host also copies it into the system journal. Podman's own events (container created, started, removed, with image and name) still go to its event log.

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

One JSON object per line in, one per line out, on the unix socket. A request has a string `id` (1 to 64 characters) and a `kind`. A response is `{id, ok: true, result}` or `{id, ok: false, error: {code, message}}`.

| Kind | Request | Result |
|---|---|---|
| `ping` | `{id, kind: "ping"}` | `{pong: true}` |
| `log` | `{id, kind: "log", event, fields?}`: `event` is `[a-z][a-z0-9_.-]{0,63}`, `fields` at most 32 string, number, boolean or null values | `{seq}`: the record's number in the run |

A `log` appends `{ts, run, seq, kind: "log", event, fields}` to the trace file (mode 0600). Error codes: `bad-json`, `bad-request` (the schema failed, including any extra property), `unknown-kind` (any kind not in the table), `too-large` (a line over 65536 characters; the broker then hangs up) and `trace-failed`.

The set is closed. The broker offers no request that starts a process or a container, and it must not import one. Only the launcher starts containers. To add a kind, add its schema to `Request` in `protocol.ts`, its result to `Results`, and a case to `answer` in `broker.ts`; the compiler flags a missing case or result.

Not yet limited: how much a program can log. A quota belongs with the runtime's per-run limits.

## Tests

`test/seccomp.test.ts` and `test/launcher.test.ts` are Hegel properties and need no podman. `test/broker.test.ts` runs the broker on a real socket in a temp directory. `test/sandbox.test.ts` starts the broker and a container through the two commands and reads what `probe/probe.py` saw from inside: ping works and an unknown kind is refused, a log reaches the trace file, only loopback exists and neither the host's loopback nor an outside address answers, every denied call and every namespace flag of `clone` fails with `ENOSYS` (one case each) while threads and subprocesses work, the program is not root, its uid and gid 1000 map to subordinate host ids, and it has no capabilities in any set (inheritable, permitted, effective, bounding, ambient), the root is read-only, the workspace is writable, the docs can be read but not written or removed, and the only host files mounted are the workspace, the docs, the broker socket and what podman itself makes. A second container starts with `PODMAN_USERNS=keep-id`, proxy variables with credentials, a `CONTAINER_HOST`, a `containers.conf` that asks for host namespaces and an `XDG_RUNTIME_DIR` holding a planted pause process, whose namespace maps uid 1000 onto the host user, in the caller's environment, and its uid still maps to a subordinate uid, no proxy variable reaches it, and its pids, hostname and cgroup are its own. A pause process planted the same way in a state directory given to the launcher makes it refuse, and so does one that maps only gid 1000 onto the host user's group. So does a state directory owned by a subordinate uid. A crafted store with a layer that is a symlink to a host directory is not used when the caller's `XDG_DATA_HOME` names it, and the launcher refuses it as its `storage/` or recorded in its database. A graphroot or runroot that group and others can write makes it refuse too. `load` puts an image from a tarball into a new state's store. Two more start with a hostile configuration, once through the caller's `HOME` and `XDG_CONFIG_HOME` and once through `CONTAINERS_CONF` and `CONTAINERS_CONF_OVERRIDE`: a containers.conf with a host volume, a variable, a device, the annotation that keeps the host user's groups and a hooks directory whose hook writes a file on the host, and a user mounts.conf. None of it shows inside, and the hook never runs. One more container is started from an image built with a `HEALTHCHECK`, and one with a command named `systemd`; both start, and the cgroup filesystem stays read-only. The container's `/etc/hosts` and `/etc/passwd` name neither the host nor its user, what the probe prints is not in the host's journal, and a launch with an image not in the store fails without contacting the registry. `test/seccomp.test.ts` holds the denied list and the clone flags literally, so dropping one fails a test.

That last file skips with a message (`SKIPPED sandbox container tests: ...`) only when podman is not on `PATH` or the image is not in the launcher's store. When the launcher refuses the podman it finds, the tests fail, starting with "the launcher accepts this host's podman", which prints the refusal. The image is `docker.io/library/python:3.13-alpine`, or `LAMO_SANDBOX_TEST_IMAGE`; pull it once with `podman pull`, then `podman save` it and `load` it. The tests make other states in `TMPDIR`; each gets its own store and pause process, and the tests remove both.

## Not done

CPU and memory limits for runaway programs are untested (server-box has no systemd user session, so podman falls back to cgroupfs). The runtime that starts the broker and the launcher per run, the SDK and the real request kinds come next.
