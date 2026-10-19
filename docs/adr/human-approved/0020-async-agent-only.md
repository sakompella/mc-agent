# 0020. The async agent is the only agent; both earlier harnesses are removed

- Status: accepted
- Date: 2026-10-10
- Approved by: the user, 2026-10-10

## Context

ADR-0008 made two TypeScript harnesses, and ADR-0018 made the goal-first one (`agent-ts/`, one rebuilt v0.1-style request per step) the agent while keeping the blocking one (`agent-ts-blocking/`) until the user decided. Live comparisons between them were mostly noise. The agent being built now is the async design in `docs/AGENT_DESIGN.md`: one long-lived conversation, mostly async tools, a movement controller and a GUI controller.

## Decision

Both earlier harnesses are removed. Git keeps them: tag `harnesses-final` is the last commit with both, and a worktree at that tag runs either one as a baseline.

- `agent-ts-blocking/` is deleted now.
- The goal-first loop in `agent-ts/src/` is deleted when the new agent lands. The parts the new agent reuses (model client, bridge client, run log, manifest) stay. The new agent's code then moves up to `agent-ts/src/`.

## Consequences

ADR-0008 and ADR-0018's choice of agent are superseded. Until the new agent plays live through the current bridge, live baselines come from the tag. `liveeval` and the docs point at the new agent once it has a live entry point.

## Evidence

The user's decision on 2026-10-10. Tag `harnesses-final` (deb55e0).
