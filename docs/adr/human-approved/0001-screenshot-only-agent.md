# 0001. The agent sees only what a player sees

- Status: accepted
- Date: 2026-10-09
- Approved by: Owner, original brief (2026-10-07)

## Context

The project tests whether a model can play Minecraft from the screen, like a person.

## Decision

The agent gets the screenshot, the objective and its own past actions and reasons. Coordinates, block and entity data, RCON and server events never go into a model request. They may be used only to build scenes and to score runs.

## Consequences

Scoring needs a separate evaluator path (`agent/live_eval.py`, the telemetry plugin). Any new input to the model must be checked against this rule.

## Evidence

docs/OWNER_RULES.md
