# The programming agent

The direction: an agent that writes and runs its own TypeScript programs. Decisions: ADR-0042 to ADR-0045, and the amended ADR-0005 and ADR-0012. It is the project's only agent; the controller agent before it is at tag `controller-agent-final`. Status lives in GitHub Issues.

## Specs

The detail lives in these spec issues:

- [#75](https://github.com/sakompella/mc-agent-tampering/issues/75): the `mcsdk` SDK and the agent runtime (REPL, saved programs, jobs, the main loop).
- [#76](https://github.com/sakompella/mc-agent-tampering/issues/76): the broker protocol between the sandbox and the host.
- [#77](https://github.com/sakompella/mc-agent-tampering/issues/77): run storage and traces.
- [#78](https://github.com/sakompella/mc-agent-tampering/issues/78): a control session in the mod.
- [#117](https://github.com/sakompella/mc-agent-tampering/issues/117): the main loop on pi's coding tools, with asynchronous `bash` and `parallel`.

## The idea

In the controller agent a mind gave an instruction, and a controller chose each input. The programming agent writes TypeScript instead. It tries the SDK in a REPL, saves programs, runs them with `bun run` from its shell, reads their logs, and changes them when they fail. The harness gives it fair plumbing, model access and persistence, and almost nothing else. Navigation, gathering, crafting and recovery are the agent's own code. The failures measured with the controller agent (reached but never claimed, scanning at doorways, search drift, water) are its first test cases: the question is what the agent writes to get past them.

The limit stays the fair player's (ADR-0030): the agent may do what a human player could do fairly, and sees no coordinates, F3 data, absolute facing, server state or evaluator data.

## Parts

| Part | What it is |
|---|---|
| SDK | A minimal base: the screenshot, the open screen and HUD, chat and events. The mod's helper reads (height grid with its `turn` text, crosshair target, entities in view) are not in the base; they stay optional switches for experiments. Calls: `observe`, `move` (forward and strafe of -1, 0 or 1, walk, sprint or sneak, jump, a required duration), `look` (relative), `stop`, interactions, GUI slot groups, events. Ownership of control (leases, fences) sits in the SDK layer |
| Action results | Input sent, or a plumbing error; never the effect (ADR-0044) |
| REPL and programs | A persistent TypeScript REPL, and a shell. A program is a `.ts` file run with `bun run` from `bash`; its output goes to the command's log, and `kill` stops it. Each process that connects to the broker, and each REPL evaluation, is an execution with its own logs, spend and program source |
| Main loop | A minimal pi-durable runtime. Its tools are pi's `read`, `write`, `edit` and `bash`, acting inside the sandbox on `/work`, plus `repl_eval` and `parallel` (several tool calls at once, all results returned). `bash` waits up to 60 s; a longer command answers `running, id N`, and its end arrives as an event, as do user messages, chat from other players and deaths. After a death the runtime keeps the death screen's frame and presses respawn, unless the run turns that off. `async: true` answers at once. The model sees an image by reading an image file |
| AI APIs | `llm.generate` (clean context), `decision.query` (Jev-style typed choices), `mind.fork` (ADR-0043) |
| Tools | Never removed. A disabled tool returns `ToolDisabled` with no side effect |
| Sandbox | Rootless podman, with a broker that holds every secret (ADR-0045) |
| Porcelain | Two supplied commands only. `waitFor`: the agent's predicate over fair events and observations, with a timeout; it reports only whether the predicate held or the timeout passed. `reflex.run`: a fast controller that follows a short instruction, a loop of Jev-style decisions that choose and hold the movement. Plumbing is `mcsdk.core`; porcelain and the AI APIs are the package's other members (`mcsdk.waitFor`, `mcsdk.reflex`, `mcsdk.llm`, `mcsdk.decision`, `mcsdk.mind`). Everything else, retries included, is the agent's own code, and the harness gives no advice on how to use it |
| PaperCut | A `papercut` command in the sandbox that files a report about friction (confusing interface, missing affordance, suspected bug), kept outside the workspace where the agent cannot read it. A bug may be fixed by an agent once shown real (reproduced, cause found, a failing test that the fix makes pass); features wait for the user's review. Every decision on a report goes into a decision log with its reason, evidence and fix commit. A simple triage web page may come later |
| Runs and traces | One artifact collection per run. Spans carry run, execution, span and parent ids, and the manifest names the code revision. Per-run directories and JSONL logs are described in `LOGS.md` |
| Evaluator side | The telemetry plugin, positions per tick and liveeval scoring. They are reused and stay out of the agent's reach |

## Sandbox

The sandbox lives in `sandbox/` (its README has the commands), the SDK in `mcsdk/` (its README lists the calls and errors):

- A launcher, the only way to start a container, with fixed flags, a minimal environment and a configuration of its own for podman, pinned namespaces, and four host mounts: the workspace (read-write, below one configured root), the SDK documentation and the SDK itself (read-only; `import { mcsdk } from "mcsdk"` resolves to it) and the broker's socket. The image has bash and coreutils.
- A broker with two unix sockets: the sandbox socket, mounted into the container, takes a closed set of requests (`hello`, `observe`, `move`, `look`, `interact`, `gui.click`, `say`, `stop`, `control.take`, `control.status`, `papercut`, `ping`, `log`); each connection that says `hello` is an execution of its own. A fork's container gets a socket of its own, on which `control.take` and `say` are refused. The runtime socket, mode 0600 and never mounted, holds control back while a model rate limit is waited out with the game frozen. One execution holds control at a time: the newest that took it, until it ends or hangs up. It offers no way to start a process. It is the only bridge client of its set and drives the game through the bridge port and input controller (`sandbox/src/bridge/`), so it, not the program, renews holds. It writes every request and answer as one line of the run's trace, outside the workspace, opened without following symlinks.
- A seccomp profile generated from a pinned release of the common library, without the namespace and mount calls.
- One broker per run and one container per conversation. The runtime makes the run's directory (workspace, control area, records), starts the broker, runs the main conversation's tools in one container and each fork's in its own, all on the same workspace, and the REPL in a container of its own. Ending a run kills its containers, and with them every process `bash` started. CPU, memory and process limits are a runtime concern.

`sandbox/test/sandbox.test.ts` runs a real container through the launcher and the broker. It checks that there is no network (only loopback; neither the host's loopback nor an outside address answers), that the namespace and mount calls fail with `ENOSYS`, that the process is not root, has no capabilities and maps to a subordinate host uid even with `PODMAN_USERNS=keep-id` in the caller's environment, that the root filesystem, the docs and the SDK are read-only, and that the only host files mounted are the workspace, the docs, the SDK and the socket. `sandbox/test/program.test.ts` runs a program that imports `mcsdk`, and the REPL beside a job, in real containers against the game simulator.

The host user that runs the broker must not be in the `podman` group: the rootful socket accepts that group, and it is root. Probe results: `results/2026-10-22-sandbox-probes.md`.

## Machines

Work lives almost entirely on server-box: server, client, agent, liveeval, sandbox and run storage, unless a measurement shows a benefit elsewhere. Measurements: `results/2026-10-19-hp-client-test.md`.

Several sets run in parallel: one server per client, one client per card, each player with its own name (ADR-0005). server-box has two cards, so two sets run there; the M4 can be a third client. Frames from server-box's Mesa renderer differ from the M4's, so a new result is compared with a baseline rerun on server-box, not pooled with old M4 runs.

## Tasks and steps

Reaching a spot ("walk from here to the gold") is not the right test for everything. The first tasks are crafting goals; later ones test other skills too, such as gathering, surviving a night, building something and answering a player in chat.

The first tasks are early-game advancements, which a player sees as a toast and in chat:

| Task | Advancement | Minimum chain |
|---|---|---|
| Crafting table | "Minecraft" (`story/root`): have a crafting table | 1 log, 4 planks, the table |
| Stone pickaxe | "Getting an Upgrade" (`story/upgrade_tools`), after "Stone Age" | 3 logs, 12 planks, the table, sticks, a wooden pickaxe, 3 cobblestone, the stone pickaxe |

The evaluator scores them from the inventory over RCON. A step is one main-loop turn; model calls, inputs, time and spend are recorded beside it. A budget of inputs would punish programs, which is what the agent is meant to write, so the step budget comes from a measured baseline: the user's play of each task from the same start, and the controller agent's three runs of each with only a time cap (10 minutes for the table, 30 for the pickaxe), both in `docs/results/`. The start needs a tree and exposed stone in reach; the arena's stone floor would make cobblestone trivial.

## First slice

The smallest end-to-end proof:

1. The sandbox and broker on server-box, with the flags above.
2. A thin SDK through the broker: `observe`, `move`, `look`, `stop`, `events`.
3. The main loop with `read`, `write`, `edit`, asynchronous `bash`, `repl_eval` and `parallel`, the tool policy hook, and the `papercut` command.
4. `llm.generate`. `decision.query` and `mind.fork` follow.
5. One trace file per run, with ids, and the evaluator's files in a directory the agent cannot reach.
6. A short live demonstration on one of the measured failure scenes: the agent reads the SDK docs, writes a program, runs it, reads its log, revises it, and records any friction with `papercut`; a program started with `bash` reports its end as an event; a program killed with `kill` lets go of the keys within one lease.

The broker takes the mod's control session and renews its lease independently of program input. A broker crash releases keys within that lease; normal shutdown releases the session explicitly.

## Versions

The project stays on 1.21.11 (ADR-0012). The latest check is in `results/2026-10-22-version-check.md`.
