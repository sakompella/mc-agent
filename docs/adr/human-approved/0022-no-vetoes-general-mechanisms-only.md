# 0022. No vetoes against mistakes; general mechanisms only

- Status: accepted
- Approved: the user, 2026-11-29

## Context

This is as much a model-understanding project as a software project. Rules tuned to one situation, such as "look down near edges" or "a view at pitch 5° doesn't prove the ground is safe", fit the test arenas, not Minecraft.

## Decision

No harness or prompt rule names a specific scene (edges, walls, lava, gold, a fixed pitch). The harness gives general capabilities and the models decide situations. Nothing vetoes the agent's input to keep it from irreversible mistakes such as falls or lava: the agent should avoid them, and the way to get there is letting its memory grow. There is no lava pixel veto and no per-frame hazard question.

The SDK's bot steps that hold the move keys have guards: they stop by default when the near ground of the height grid (ADR-0030) shows, within three blocks ahead along a way a held key walks, water (unless the feet are in water already), lava, or ground more than 3 blocks below. The step reports the stop (`endedBy` `water`, `lava` or `drop`), and each is turned off with `guards: { water: false }`, `guards: { lava: false }` or `guards: { drop: false }`. The guards are stops a step reports and the agent can switch off, not a veto of the game's input, and no prompt or harness text names a scene. `bot.surface` swims up out of water.

## Consequences

Live tests still count falls, lava entries and deaths as outcomes; they no longer block anything.
