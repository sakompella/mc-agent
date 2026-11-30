# 0020. One agent in the tree; earlier agents are removed and kept at tags

- Status: accepted
- Approved: the user, 2026-10-26

## Context

The earlier setup had two TypeScript harnesses, a goal-first one (`agent-ts/`, one rebuilt v0.1-style request per step) and a blocking one (`agent-ts-blocking/`). Live comparisons between them were mostly noise. The async agent replaced both: one long-lived conversation, mostly async tools, a movement controller and a GUI controller. It became the controller agent (`CONTEXT.md`), and the programming agent (ADR-0042) later replaced it.

## Decision

The tree holds one agent. An agent that is replaced is removed, and a tag keeps it; a worktree at the tag runs it as a baseline.

- Both earlier harnesses are removed: tag `harnesses-final` is the last commit with both.
- The controller agent (`agent-ts/`) is removed: tag `controller-agent-final` is the last commit with it.
- The programming agent (`sandbox/`) is the only agent.
- The 3D viewer (`viewer/`) and the mod's viewer feed, which put hidden world state inside the client the agent plays through, are removed: tag `viewer-final` is the last commit with them. `run-viewer/` and BlueMap stay.

## Consequences

The Python agent is also removed and remains at tag `v0.1`; `liveeval/` is the evaluator, not an agent. The programming agent's live entry point is `sandbox/src/cli.ts agent`. Historical baselines come from the tags, not from a second agent in this tree.
