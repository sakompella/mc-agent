# 0042. The agent writes its own programs over fair plumbing

- Status: accepted
- Date: 2026-10-22
- Approved by: the user, 2026-10-23

## Context

The agent before this one, the controller agent (tag `controller-agent-final`), was a mind over two action modes. Its controllers chose each input, and its tools were a fixed list. Live tests showed where it failed: it reached a target and never claimed it, it turned in place at doorways, its search drifted, and water and drops wrecked long sessions (issues #42 to #48).

RuneBench showed another shape: an agent that writes and runs code against a stable SDK, sees its program fail, and improves it. The user chose that shape for this project on 2026-10-22. The point is to see what an agent builds for itself when the harness gives it reliable plumbing and little else. The measured failures are its first test cases, not reasons to wait.

## Decision

The agent is a programming agent. It writes the behaviour; the harness supplies the plumbing.

- **Package.** Agent code imports one TypeScript package, `mcsdk`, as one object: `import { mcsdk } from "mcsdk"` (ticket #81). Plumbing is `mcsdk.core` (for example `mcsdk.core.move(...)`); everything else hangs off the same object: `mcsdk.waitFor`, `mcsdk.reflex`, and the AI APIs `mcsdk.llm`, `mcsdk.decision` and `mcsdk.mind` (ADR-0043). One import gives the agent the whole surface, and the REPL can list it (the user, 2026-10-23).
- **No advice.** The harness exposes capabilities and does not advise how to use them: no prompt guidance on latency, versioning its own workspace or asking for clarification. The agent works those out (the user, 2026-10-23).
- **Plumbing.** A TypeScript SDK over the `lamo` mod gives fair observations and relative controls, and owns control: leases, receipts, cancellation, rejection of stale commands, release on a crash. The fair-play limit of ADR-0030 is unchanged. The base environment is minimal (the user, 2026-10-23): the screenshot, the open screen and HUD, chat and events. The mod's helper reads (height grid, crosshair target, entities in view) are not part of it; they stay optional switches for experiments. Actions report that input was sent, never its effect (ADR-0044).
- **Execution.** A persistent TypeScript REPL for experiments and saved TypeScript programs that run as jobs. A job can be started, inspected, cancelled and preempted. Each keeps its stdout, stderr, logs and the exact code that ran. The main conversation stays responsive while jobs run.
- **Main loop.** A minimal pi-durable runtime holds the durable main conversation and delivers user messages and interruptions.
- **Images.** Agent code gets the frame's pixels as well as its PNG, and may write images of its own (a crop, a frame marked up) as files in its workspace. The main loop has a tool that shows it one image file from the workspace when it asks; REPL and job results carry no images. Its own model sees an image only that way (the user, 2026-10-23).
- **AI from code.** Three separate APIs (ADR-0043).
- **Porcelain.** The agent writes its own navigation, gathering, crafting, recovery and retries. No skill library, no automatic skill curation. Two porcelain commands are supplied, and nothing else (the user, 2026-10-23). One is `waitFor`: wait until a predicate over events and observations holds, or a timeout passes, and report only which of the two happened (ADR-0044). The other is reflex: `reflex.run`, a fast controller that follows a short instruction, built only on the decision API (ADR-0043): the controller agent's instinct, the Jev-style decision model choosing the drive in a loop, with its held drive and leases (ADR-0019, ADR-0034), without that agent's movement review or GUI controller and running on the same plumbing and ownership as agent code. The agent may use it or ignore it (the user, 2026-10-22).
- **PaperCut.** The only supplied utility: a log the agent writes to when something in the SDK or harness gets in its way (a confusing interface, a missing affordance, a suspected bug). A report is a claim, not a finding: an agent often blames the game or the SDK for its own mistake, or asks for a function that would do the task for it. A bug may be fixed without waiting for the user, by an agent, but only after it is shown to be real: reproduced, its cause found in the code, and a test that fails before the fix and passes after. New features and new affordances wait for the user's review. Every decision on a report (fixed, rejected, not a bug, waiting for the user) goes into a decision log with its reason and evidence, and a fix names its commit. A simple triage web page over the log may come later (the user, 2026-10-22).
- **Tools.** Tools are never removed. A fork may disable a tool: it stays in the model's tool list and its call returns a `ToolDisabled` error with no side effect. Restrictions are enforced below tool names, by the sandbox and broker (ADR-0045), so a shell or network call cannot bypass them.
- **No weave.** A program that needs help awaits a fork; there is no automatic merge of transcripts.
- **Traces and runs.** Structured spans with run, execution, span and parent ids, and one artifact collection per run. Run identity must survive replacing the map, recorder or runtime.
- **Evaluator data stays out.** CoreProtect, server coordinates, absolute facing, maps and evaluator telemetry never enter gameplay-agent inputs. A human seeing a map or heatmap does not give the agent that access.

## Consequences

- The programming agent is the only agent (ADR-0020); the controller agent was removed on 2026-10-24.
- Memory is the agent's own writable notes, programs and skills. There is no automatic skill curation and no continual harness (an earlier deferred decision, deleted 2026-10-23; git history keeps it).
- Reused as they are: the mod's allow-list reads, frame and screen ids, chat delivery once (ADR-0033), the telemetry plugin, the pi-durable journal and compaction. Adapted: the input controller's leases and fences become the SDK's ownership layer.
- Measurement keeps liveeval's discipline: fixed scenes, server-side scoring the agent never sees, and a comparison against the controller agent's results (tag `controller-agent-final`, `docs/results/`) and against humans on the same tasks.

## Evidence

`docs/PROGRAMMING_AGENT.md`, which sets out the design, and its four spec issues (#75 to #78). The audit of 2026-10-22 the direction came from is git-ignored and local to the server host.
