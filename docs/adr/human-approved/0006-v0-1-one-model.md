# 0006. v0.1: one model is the whole agent

- Status: accepted
- Date: 2026-10-09
- Approved by: Owner, 2026-10-09

## Context

Experiments with fast "System One" executors and Jev-style decision models were faster but less safe.

## Decision

v0.1 is one model, Claude Sonnet 5.5 with adaptive thinking at medium effort, deciding every step from the frame, the objective and its last 5 steps. No Jev or Jev-like decision models for now. "System Two" here only means not minimizing thinking; the prompt doesn't ask for deliberation.

## Consequences

v0.1 is tagged `v0.1`. A System One layer under it is a possible later version.

## Evidence

docs/V0_1.md
