# 0022. No guards against mistakes; general mechanisms only

- Status: accepted
- Date: 2026-10-11
- Approved by: the user, 2026-10-11

## Context

This is as much a model-understanding project as a software project. Rules tuned to one situation, such as "look down near edges" or "a view at pitch 5° doesn't prove the ground is safe", fit the test arenas, not Minecraft.

## Decision

No harness or prompt rule names a specific scene (edges, walls, lava, gold, a fixed pitch). The harness gives general capabilities and the models decide situations. There are no guards against irreversible mistakes such as falls or lava: the agent should avoid them, and the way to get there is letting its memory grow, not vetoes. The lava pixel veto and the per-frame hazard question are removed.

## Consequences

Live tests still count falls, lava entries and deaths as outcomes; they no longer block anything.

## Evidence

The user's review of `_research/control_design_v3.md`
