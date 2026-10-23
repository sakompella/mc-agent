# 0020. The async agent is the only agent; both earlier harnesses are removed

- Status: accepted
- Date: 2026-10-10
- Approved by: the user, 2026-10-10

## Context

The earlier setup had two TypeScript harnesses. The goal-first one (`agent-ts/`, one rebuilt v0.1-style request per step) became the agent while the blocking one (`agent-ts-blocking/`) remained pending the user's decision. Live comparisons between them were mostly noise. The agent being built now is the async design in `docs/AGENT_DESIGN.md`: one long-lived conversation, mostly async tools, a movement controller and a GUI controller.

## Decision

Both earlier harnesses are removed. Git keeps them: tag `harnesses-final` is the last commit with both, and a worktree at that tag runs either one as a baseline.

- `agent-ts-blocking/` is deleted now.
- The goal-first loop is removed. The async agent lives in `agent-ts/src/`.

## Consequences

The Python agent is also removed and remains at tag `v0.1`; `liveeval/` is the Python evaluator, not an agent. The async agent has the live entry point `agent-ts/src/main.ts`. Historical baselines come from the tags, not from a second agent in this tree. The planned programming agent (`docs/PROGRAMMING_AGENT.md`) is not built; until it is, the async agent stays the only agent.

## Evidence

The user's decision on 2026-10-10. Tag `harnesses-final` (deb55e0).
