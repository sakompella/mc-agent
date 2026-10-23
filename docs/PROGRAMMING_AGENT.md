# The programming agent

The direction the user set on 2026-10-22, what exists for it today, and what to build first. Only the sandbox is built (`sandbox/`): a launcher, a broker that answers `ping` and `log`, and a pinned seccomp profile. There is no SDK, runtime or AI API yet; the controller agent (`AGENT_DESIGN.md`) stays the default until the new one passes its tests and the user makes it the default. Decisions: ADR-0042 to ADR-0045, and the amended ADR-0005 and ADR-0012.

## The idea

Today the mind gives an instruction, and a controller (instinct in cruise, movement in careful) chooses each input. The new agent writes TypeScript instead. It tries the SDK in a REPL, saves programs, runs them as jobs, reads their logs, and changes them when they fail. The harness gives it fair plumbing, model access and persistence, and almost nothing else. Navigation, gathering, crafting and recovery are the agent's own code. The measured failures in `KNOWN_ISSUES.md` (reached but never claimed, scanning at doorways, search drift, water) become its first test cases: the question is what the agent writes to get past them.

The limit stays the fair player's (ADR-0030): the agent may do what a human player could do fairly, and sees no coordinates, F3 data, absolute facing, server state or evaluator data.

## Parts

| Part | What it is | Today |
|---|---|---|
| SDK | a minimal base (the user, 2026-10-23): the screenshot, the open screen and HUD, chat and events. The mod's helper reads (height grid with its `turn` text, crosshair target, entities in view) are not in the base; they stay optional switches for experiments. `observe`, `move` (forward and strafe of -1, 0 or 1, walk, sprint or sneak, jump, a required duration), `look` (relative), `stop`, interactions, GUI slot groups, events | The mod's reads and inputs exist; the SDK does not. Ownership exists only inside `agent-ts` (`agent-ts/src/live/bridge-port.ts`), not in the mod |
| Action results | input sent, or a plumbing error; never the effect (ADR-0044) | n/a |
| REPL and programs | a persistent TypeScript REPL; saved `.ts` programs run as jobs with start, inspect, cancel, preempt, stdout, stderr, logs and the code revision | none |
| Main loop | a minimal pi-durable runtime; user messages and interruptions reach it while jobs run | pi-durable 1.1.0 is in use for the current mind; its fork, `beforeTool` hooks and execution environment are unused and untested |
| AI APIs | `llm.generate` (clean context), `decision.query` (Jev-style typed choices), `mind.fork` (ADR-0043) | none; policies take game-specific packets |
| Tools | never removed; a disabled tool returns `ToolDisabled` with no side effect | static tool list, no per-tool policy |
| Sandbox | rootless podman, a broker holding every secret (ADR-0045) | built in `sandbox/` and tested with a real container (below): the launcher, a broker with only `ping` and `log`, a pinned seccomp profile. No runtime starts them yet, and the broker holds no token |
| Porcelain | two supplied commands only: `waitFor` (the agent's predicate over fair events and observations, with a timeout; reports only whether the predicate held or the timeout passed) and `reflex.run`, a fast controller that follows a short instruction: the controller agent's instinct, a loop of Jev-style decisions that choose and hold the drive. Plumbing is `mcsdk.core`; porcelain and the AI APIs are the package's other members (`mcsdk.waitFor`, `mcsdk.reflex`, `mcsdk.llm`, `mcsdk.decision`, `mcsdk.mind`). Everything else, retries included, is the agent's own code, and the harness gives no advice on how to use it | neither is built; instinct exists as an in-process policy taking a game-specific packet (`agent-ts/src/policy/`, `classifierPolicy`) |
| PaperCut | a log the agent writes to about friction (confusing interface, missing affordance, suspected bug). A bug may be fixed by an agent once shown real (reproduced, cause found, a failing test that the fix makes pass); features wait for the user's review. Every decision on a report goes into a decision log with its reason, evidence and fix commit. A simple triage web page may come later | none |
| Runs and traces | one artifact collection per run; spans with run, execution, span and parent ids | per-run directories and JSONL logs exist (`LOGS.md`); no span ids, no code revision in the manifest |
| Evaluator side | telemetry plugin, positions per tick, liveeval scoring | exists and is reused; BlueMap and CoreProtect are not installed |

## Sandbox

Built in `sandbox/` (its README has the commands):

- A launcher, the only way to start a container, with fixed flags, a minimal environment and a configuration of its own for podman, pinned namespaces, and three host mounts: the workspace (read-write, below one configured root), the SDK documentation (read-only) and the broker's socket.
- A broker on a unix socket that answers `ping` and `log` and offers no way to start a process. The trace file it writes stays outside the workspace and is opened without following symlinks.
- A seccomp profile generated from a pinned release of the common library, without the namespace and mount calls.

`sandbox/test/sandbox.test.ts` runs a real container through the launcher and the broker. It checks that there is no network (only loopback; neither the host's loopback nor an outside address answers), that the namespace and mount calls fail with `ENOSYS`, that the process is not root, has no capabilities and maps to a subordinate host uid even with `PODMAN_USERNS=keep-id` in the caller's environment, that the root filesystem and the docs are read-only, and that the only host files mounted are the workspace, the docs and the socket.

Not built: the SDK requests, the runtime that starts one broker and one container per run, and CPU, memory and process limits.

Two probes on 2026-10-22 on server-box (raw notes git-ignored), both with `--network none --cap-drop all --security-opt no-new-privileges --read-only`.

The first mounted only the workspace and one broker socket:

- The broker answered through the socket. RCON and the host's loopback ports were unreachable.
- The repo's `.env`, the site settings, `~/.ssh` and the podman socket were absent, and the environment held only the image's own variables.

The second mounted the rootful podman socket on purpose, as a negative test, and ran four variants: the same flags under podman's default seccomp profile; the same flags under a profile without namespace and mount calls; that profile plus `--user 1000:1000`; and `--userns=nomap`, which podman could not start. Results:

- New user and mount namespaces and mounts failed. Podman's default profile allows them, so the stricter profile is needed.
- The rootful socket refused every connection.
- The process's uid 1000 maps to a subordinate host uid with no host groups. The container's root still maps to the user who runs it, which is why the process must not run as root.

Open on the host: the user `USER` is in the `podman` group, so any process he runs outside a container can use the rootful socket, which is root. Removing that needs a NixOS change by the user (`KNOWN_ISSUES.md`).

## Machines

Work moves almost entirely onto server-box: server, client, agent, liveeval, sandbox and run storage (the user, 2026-10-22), unless a measurement shows a benefit elsewhere. The measurements so far, from the hp client test of 2026-10-18 and 2026-10-19 (`_research/hp_client_test.md` on the M4):

- A client under `cage` on one Quadro K420 held 29.6 to 29.8 fps at the 30 fps cap while the agent walked into new terrain. The server stayed at 2 to 4 ms per tick.
- With agent, client and server all on server-box, the agent used about 22% of one core and the host stayed 85 to 90% idle.
- Frame capture age was 127 to 132 ms at p50, against 121 to 123 ms on the M4. Decide to apply was 21 to 28 ms, against 28 ms.
- Two clients ran at once, one per card, each at the 30 fps cap.

Several sets can run in parallel: one server per client, one client per card, each player with its own name (ADR-0005). server-box has two cards, so two sets can run there; the M4 can be a third client. Not yet measured: two sets loading new terrain at once, long sessions, a larger window, client recording. Frames from server-box's Mesa renderer differ from the M4's, so new results are compared with a baseline rerun on server-box, not pooled with old M4 runs.

To do: a tracked Linux client launcher (today the `cage` wrapper lives only in `~/lamo/sandbox/mc-client-test`), a client host and several sets in `tools/mc.sh` and `run/site.env`, liveeval on server-box, and secrets for server-box (a new RCON password, an hp `.env`), which need the user's approval.

## Tasks and steps

Reaching a spot ("walk from here to the gold") is not the right test for everything. The first tasks are crafting goals; later ones should test other skills too, such as gathering, surviving a night, building something and answering a player in chat.

The first tasks are early-game advancements, which a player sees as a toast and in chat:

| Task | Advancement | Minimum chain |
|---|---|---|
| Crafting table | "Minecraft" (`story/root`): have a crafting table | 1 log, 4 planks, the table |
| Stone pickaxe | "Getting an Upgrade" (`story/upgrade_tools`), after "Stone Age" | 3 logs, 12 planks, the table, sticks, a wooden pickaxe, 3 cobblestone, the stone pickaxe |

The evaluator scores them from the inventory over RCON. A step is one mind turn; model calls, inputs, time and spend are recorded beside it. A budget of inputs would punish programs, which is what the agent is meant to write.

Before setting a step budget, measure it: the user plays each task once from the same start, and the controller agent runs each task 3 times with only a time cap (10 minutes for the table, 30 for the pickaxe). The only data so far: crafting planks from 3 logs already in the inventory took 56 s, 18 mind turns and 7 GUI-controller calls (2026-10-20). The start needs a tree and exposed stone in reach; the arena's stone floor would make cobblestone trivial.

## First slice

The smallest end-to-end proof:

1. The sandbox and broker on server-box, with the flags above. Built in `sandbox/` except the runtime that starts one broker and one container per run; the broker answers only `ping` and `log`.
2. A thin SDK through the broker: `observe`, `move`, `look`, `stop`, `events`.
3. The runtime with `repl.eval`, `program.run`, `program.status`, `program.cancel`, `papercut` and `say`, and the tool policy hook.
4. `llm.generate`. `decision.query` and `mind.fork` follow.
5. One trace file per run, with ids, and the evaluator's files in a directory the agent cannot reach.
6. A short live demonstration on one of the measured failure scenes: the agent reads the SDK docs, writes a program, runs it, reads its log, revises it, and records any friction in PaperCut; a chat message preempts the job; a killed job lets go of the keys within one lease.

While the broker is the only process with the bridge token, the mod-side control session can wait for the next slice.

## Versions

Checked on 2026-10-22 against the Mojang manifest, Fabric meta, PaperMC and Modrinth: the newest release is 26.3 (Java 25). 1.21.11 still has Paper build 132 (deployed), Fabric loader 0.19.5, Sodium 0.8.15-beta.1, ReplayMod 2.6.28 (2026-10-18), CoreProtect 24.1, BlueMap 5.16 (the last tagged for 1.21.11) and Flashback 0.39.10. Tags are publisher metadata, not tests. The project stays on 1.21.11 (ADR-0012).

## Open questions

- When the new agent becomes the default, ADR-0020, ADR-0021, ADR-0023, ADR-0024, ADR-0033 and ADR-0013 need updating or deleting.
