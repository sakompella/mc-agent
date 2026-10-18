# 0039. The bridge clicks a point of the screen, not a slot index

- Status: accepted
- Date: 2026-10-18
- Approved by: Agent, 2026-10-18, for issue #35, as a deviation from the issue's wording "by its index" (not yet approved by the user)

## Context

Issue #35 asked for a click input that names a slot of the open screen by its index. The GUI controller does not have indices to name. `/screen` lists only the slots that hold an item, so an empty crafting-grid cell has no index in what the controller is told, and the controller answers a click as `x` and `y` fractions of the picture, with a button and a modifier (`policy/gui-sonnet.ts`). A slot index would need a second source for it: a lookup from point to slot, written by us, which would have to agree with where Minecraft draws and hit-tests each screen (recipe book, creative tabs, widgets that are not slots).

## Decision

`POST /input` takes `click: {x, y, button, shift, screen}`: a point of the frame as fractions from its top left, the button, the shift modifier, and the number of the screen the frame was drawn with. The tick turns the fractions into GUI-scaled coordinates and gives the open screen a press and a release there (`mouseClicked`, `mouseReleased`, with a `MouseButtonEvent` that carries the button and the shift bit), the way a player's mouse does. Minecraft's own screen code finds what is under the point, slot or not.

The screen number is `X-Screen-Id` on every frame: a counter that changes whenever the open screen becomes a different object. A click names the number of its basis frame, and the tick refuses it, doing nothing, when no screen is open or the open screen has another number. The refusal is reported: the tick still passes the click's input number, and `GET /input` lists it in `refused_seqs`. The port reports such a click `rejected` with `stale-screen`, and the input controller ends the action as `wrong-screen`. A frame with no `X-Screen-Id` (an older mod) gives a click nothing to name, so the port refuses it `unsupported` without sending.

## Consequences

- No lookup table and no slot model in the agent or the mod; every screen that takes a mouse takes this click, menus and buttons included.
- The screen number never reaches a model. It stays between the port and the mod, and it is a counter, not something the player sees (ADR-0030).
- A click is not idempotent, so an unknown answer is never retried (as for taps).
- "Same kind of screen" is not "same screen": a container closed and opened again gets a new number, so a click chosen before is refused.
- The issue's wording "by its index" is not met; the effect on the game is the same click a player makes.

## Evidence

`mod/src/main/kotlin/dev/lamo/GuiClick.kt`, `ScreenIdentity.kt`, `mod/README.md` ("Click"), `agent-ts/src/live/bridge-port.ts`, `agent-ts/test/live.test.ts` ("clicks over the current bridge"), `docs/CONTROL_CONTRACT.md`. In the 1.21.11 client, `AbstractContainerScreen.mouseClicked` and `mouseReleased` read the shift state from `MouseButtonEvent.hasShiftDown()` (modifier bit 1) and pick the hovered slot from the event's coordinates, so a press and release in one tick act like a player's click.
