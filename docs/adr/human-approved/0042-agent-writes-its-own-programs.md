# 0042. The agent writes its own programs over fair plumbing

- Status: accepted
- Date: 2026-10-22
- Approved by: the user, 2026-10-23
- Amended by the user, 2026-10-24: the main loop's tools are pi's coding tools, `bash` is asynchronous, the REPL is removed, and programs, chat and PaperCut leave the harness's tools.

## Context

The agent before this one, the controller agent (tag `controller-agent-final`), was a mind over two action modes. Its controllers chose each input, and its tools were a fixed list. Live tests showed where it failed: it reached a target and never claimed it, it turned in place at doorways, its search drifted, and water and drops wrecked long sessions (issues #42 to #48).

RuneBench showed another shape: an agent that writes and runs code against a stable SDK, sees its program fail, and improves it. The user chose that shape for this project on 2026-10-22. The point is to see what an agent builds for itself when the harness gives it reliable plumbing and little else. The measured failures are its first test cases, not reasons to wait.

## Decision

The agent is a programming agent. It writes the behaviour; the harness supplies the plumbing.

- **Package.** Agent code imports one TypeScript package, `mcsdk`, as one object: `import { mcsdk } from "mcsdk"` (ticket #81). Plumbing is `mcsdk.core` (for example `mcsdk.core.move(...)`); everything else hangs off the same object: `mcsdk.waitFor`, `mcsdk.reflex`, and the AI APIs `mcsdk.llm`, `mcsdk.decision` and `mcsdk.mind` (ADR-0043). One import gives the agent the whole surface, and code can list it (the user, 2026-10-23).
- **No advice.** The harness exposes capabilities and does not advise how to use them: no prompt guidance on latency, versioning its own workspace or asking for clarification. The agent works those out (the user, 2026-10-23).
- **Plumbing.** A TypeScript SDK over the `lamo` mod gives fair observations and relative controls, and owns control: leases, receipts, cancellation, rejection of stale commands, release on a crash. The fair-play limit of ADR-0030 is unchanged. The base environment is minimal (the user, 2026-10-23): the screenshot, the open screen and HUD, chat and events. The mod's helper reads (height grid, crosshair target, entities in view) are not part of it; they stay optional switches for experiments. Actions report that input was sent, never its effect (ADR-0044).
- **Execution.** The agent writes TypeScript files in its workspace and runs them with `bun run` from `bash` in the sandbox. There is no REPL: experiments are small files too (the user, 2026-10-24). The harness has no tools of its own to start, inspect or cancel programs. Every process that connects to the broker is an execution of its own, with its logs, spend and the source of the program it ran. An execution holds control only after it takes it with an SDK call; the newest taker wins, and the fence refuses the old holder's input in flight. Control passes when another execution takes it, and is released when its holder ends or hangs up.
- **Main loop.** A minimal pi-durable runtime holds the durable main conversation and delivers user messages and interruptions. Its tools are pi's coding tools as pi-durable ships them, `read`, `write`, `edit` and `bash`, acting inside the sandbox on the workspace, and one more: `parallel`, which runs several tool calls at once and returns all their results. Nothing else (the user, 2026-10-24). Chat and PaperCut are commands, not tools: `say` is plumbing (`mcsdk.core.say` from code, and a `say` command in the sandbox), and `papercut` is a command (below).
- **Asynchronous bash.** `bash` waits up to 60 seconds. A command that ends by then returns its exit code and the tail of its output. One that does not returns `running, id N` at once, and its end (exit code and the tail of its output) arrives later as an event in the main conversation, as a non-blocking tool call did in the controller agent's Unreal-style harness. With `async: true`, `bash` returns the id without waiting. A command's whole output goes to a log file the agent can read while it runs, and the agent stops a command with `kill` from `bash` (the user, 2026-10-24).
- **Images.** Agent code gets the frame's pixels as well as its PNG, and may write images of its own (a crop, a frame marked up) as files in its workspace. The main loop sees an image when it reads an image file with `read`, so it sees a frame once its code has saved the frame as a file; `bash` results carry no images. Its own model sees an image only that way (the user, 2026-10-23).
- **AI from code.** Three separate APIs (ADR-0043).
- **Porcelain.** The agent writes its own navigation, gathering, crafting, recovery and retries. No skill library, no automatic skill curation. Two porcelain commands are supplied, and nothing else (the user, 2026-10-23). One is `waitFor`: wait until a predicate over events and observations holds, or a timeout passes, and report only which of the two happened (ADR-0044). The other is reflex: `reflex.run`, a fast controller that follows a short instruction, built only on the decision API (ADR-0043): the controller agent's instinct, the Jev-style decision model choosing the drive in a loop, with its held drive and leases (ADR-0019, ADR-0034), without that agent's movement review or GUI controller and running on the same plumbing and ownership as agent code. The agent may use it or ignore it (the user, 2026-10-22).
- **PaperCut.** The only supplied utility: `papercut`, a small TypeScript script on disk in the sandbox, run by its shebang with bun (`#!/usr/bin/env bun`), that files a report when something in the SDK or harness gets in its way (a confusing interface, a missing affordance, a suspected bug). The report is stamped with the run and where it came from and kept where the runtime collects it, outside the workspace; the agent can file reports but not read them (the user, 2026-10-24). A report is a claim, not a finding: an agent often blames the game or the SDK for its own mistake, or asks for a function that would do the task for it. A bug may be fixed without waiting for the user, by an agent, but only after it is shown to be real: reproduced, its cause found in the code, and a test that fails before the fix and passes after. New features and new affordances wait for the user's review. Every decision on a report (fixed, rejected, not a bug, waiting for the user) goes into a decision log with its reason and evidence, and a fix names its commit. A simple triage web page over the log may come later (the user, 2026-10-22).
- **Tools.** A conversation's tools are never removed. A fork may disable a tool: it stays in the model's tool list and its call returns a `ToolDisabled` error with no side effect. Restrictions are enforced below tool names, by the sandbox and broker (ADR-0045), so a shell or network call cannot bypass them.
- **No weave.** A program that needs help awaits a fork; there is no automatic merge of transcripts.
- **Traces and runs.** Structured spans with run, execution, span and parent ids, and one artifact collection per run. Run identity must survive replacing the map, recorder or runtime.
- **Evaluator data stays out.** CoreProtect, server coordinates, absolute facing, maps and evaluator telemetry never enter gameplay-agent inputs. A human seeing a map or heatmap does not give the agent that access.

## Consequences

- The programming agent is the only agent (ADR-0020); the controller agent was removed on 2026-10-24.
- Memory is the agent's own writable notes, programs and skills. There is no automatic skill curation and no continual harness (an earlier deferred decision, deleted 2026-10-23; git history keeps it).
- Reused as they are: the mod's allow-list reads, frame and screen ids, chat delivery once (ADR-0033), the telemetry plugin, the pi-durable journal and compaction. Adapted: the input controller's leases and fences become the SDK's ownership layer.
- Measurement keeps liveeval's discipline: fixed scenes, server-side scoring the agent never sees, and a comparison against the controller agent's results (tag `controller-agent-final`, `docs/results/`) and against humans on the same tasks.

## Evidence

The spec issues #75 to #78, and #117 for the main loop's tools. The audit of 2026-10-22 the direction came from is git-ignored and local to the server host.
