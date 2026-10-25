# 0039. GUI input may name a screen point or an inventory slot

- Status: accepted
- Date: 2026-10-18
- Approved by: the user, 2026-10-20

## Context

A human clicks a visible slot or another point in an open GUI. The bridge can turn either description into the same mouse input. Naming a slot fits the fair-play capability limit of ADR-0030 and avoids making the model estimate coordinates for a slot it can identify.

## Decision

GUI input may name a point of the screen or an inventory slot. The mod turns a named slot into the same click a player would make. The click may select a mouse button and the shift modifier. It must refer to the open screen it was chosen for; if that screen changes before input applies, the bridge refuses the click.

Agent code sees the screen's identity as `screen.id` on every observation and names it in the click. It carries no world information, so it may reach a model. An uncertain click is not retried, because clicking twice can have a different effect.

## Consequences

A named target carries the current menu slot index instead of point fractions. The mod resolves an active, visible slot to its centre and sends the same mouse press and release as a point click. It does not mutate inventory or send a direct slot-operation packet. Empty visible slots are reported too, so they can be named as destinations. Creative-mode tabs use point clicks, because their rearranged slot visibility is not available for named targets.

The current input format, screen identity check and refusal reporting are documented in `mod/README.md`, under "Click".

## Evidence

`mod/src/main/kotlin/dev/lamo/GuiClick.kt`, `ScreenIdentity.kt`, `sandbox/src/bridge/bridge-port.ts`, `sandbox/test/bridge-port.test.ts`.
