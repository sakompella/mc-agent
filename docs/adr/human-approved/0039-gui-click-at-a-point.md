# 0039. GUI input may name a screen point or an inventory slot

- Status: accepted
- Date: 2026-10-18
- Approved by: the user, 2026-10-20

## Context

A human clicks a visible slot or another point in an open GUI. The bridge can turn either description into the same mouse input. Naming a slot fits the fair-play capability limit of ADR-0030 and avoids making the model estimate coordinates for a slot it can identify.

## Decision

GUI input may name a point of the screen or an inventory slot. The mod turns a named slot into the same click a player would make. The click may select a mouse button and the shift modifier. It must refer to the open screen it was chosen for; if that screen changes before input applies, the bridge refuses the click.

Screen identity stays between the bridge and the agent's input code and never reaches a model. An uncertain click is not retried, because clicking twice can have a different effect.

## Implementation status

Point clicks are implemented. Inventory-slot naming is approved but is a separate later implementation task. This decision does not claim slot naming exists today.

The current input format, screen identity check and refusal reporting are documented in `mod/README.md`, under "Click".

## Evidence

`mod/src/main/kotlin/dev/lamo/GuiClick.kt`, `ScreenIdentity.kt`, `agent-ts/src/live/bridge-port.ts`, `agent-ts/test/live.test.ts`, `docs/CONTROL_CONTRACT.md`.
