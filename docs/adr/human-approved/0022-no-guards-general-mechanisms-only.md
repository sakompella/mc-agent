# 0022. No guards against mistakes; general mechanisms only

- Status: accepted
- Date: 2026-10-11
- Approved by: the user, 2026-10-11
- Amended by an agent on Aditya's instruction of 2026-11-22 (passed on by the coordinator; he may want to confirm): the SDK's bot steps that hold the forward key end by default when the height grid shows water two blocks ahead or less, or ground proved more than 3 blocks below three blocks ahead or less (`endedBy` `water` or `drop`), and each is turned off with `guards: { water: false }` or `guards: { drop: false }`. It is a stop that the step reports and the agent can switch off, not a veto of the game's input, and no prompt or harness text names a scene. `bot.surface` swims up out of water. The rest of the ADR stands.

## Context

This is as much a model-understanding project as a software project. Rules tuned to one situation, such as "look down near edges" or "a view at pitch 5° doesn't prove the ground is safe", fit the test arenas, not Minecraft.

## Decision

No harness or prompt rule names a specific scene (edges, walls, lava, gold, a fixed pitch). The harness gives general capabilities and the models decide situations. There are no guards against irreversible mistakes such as falls or lava: the agent should avoid them, and the way to get there is letting its memory grow, not vetoes. The lava pixel veto and the per-frame hazard question are removed.

## Consequences

Live tests still count falls, lava entries and deaths as outcomes; they no longer block anything.

## Evidence

The user's review of `_research/control_design_v3.md`
