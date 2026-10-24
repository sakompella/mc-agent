# 0020. One agent in the tree; earlier agents are removed and kept at tags

- Status: accepted
- Date: 2026-10-10
- Approved by: the user, 2026-10-10; extended 2026-10-24

## Context

The earlier setup had two TypeScript harnesses. The goal-first one (`agent-ts/`, one rebuilt v0.1-style request per step) became the agent while the blocking one (`agent-ts-blocking/`) remained pending the user's decision. Live comparisons between them were mostly noise. The async agent replaced both: one long-lived conversation, mostly async tools, a movement controller and a GUI controller. It became the controller agent (`CONTEXT.md`), and the programming agent (`docs/PROGRAMMING_AGENT.md`, ADR-0042) later replaced it.

## Decision

The tree holds one agent. An agent that is replaced is removed, and a tag keeps it; a worktree at the tag runs it as a baseline.

- Both earlier harnesses are removed: tag `harnesses-final` is the last commit with both.
- The controller agent (`agent-ts/`) is removed: tag `controller-agent-final` is the last commit with it (the user, 2026-10-24).
- The programming agent (`sandbox/`) is the only agent.

## Consequences

The Python agent is also removed and remains at tag `v0.1`; `liveeval/` is the Python evaluator, not an agent. The programming agent's live entry point is `sandbox/src/cli.ts agent`. Historical baselines come from the tags, not from a second agent in this tree.

## Evidence

The user's decisions on 2026-10-10 and 2026-10-24. Tags `harnesses-final` (deb55e0) and `controller-agent-final` (0445f10).
