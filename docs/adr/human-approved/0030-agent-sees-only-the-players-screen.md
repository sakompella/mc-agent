# 0030. The agent may do what a human player could do fairly

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-20
- Amended by the user, 2026-10-20, with the fair-play capability limit and explicit F3 ban.

## Context

The project tests whether a model can play Minecraft like a person. Reading pixels is one way to do that, not the capability limit. Extra client hooks can save slow or pointless interactions without giving the agent hidden information.

## Decision

The agent may do what a human player could do in most fair situations, even if it needs extra mod hooks and code. Prefer a more capable agent over a strict keyboard-and-mouse-only interface.

Any F3 or F3-style information is blocked, coordinates included. Nothing privileged, including RCON, telemetry or server state, goes into a model request. Client hooks must respect those limits; the permission to add hooks does not permit hidden world information.

Allowed examples:

- the rendered frame;
- which screen is open (the game world, inventory, a container, crafting, chat, the death screen, a menu) and its title;
- the HUD as shown: health, hunger, armor, air, experience level. The hotbar is on screen too, but for now it stays in the frame only, with no text hint;
- inventory and container contents while that screen is open;
- chat and system messages while they are on screen, such as death messages;
- information a player would get by hovering the mouse over something already on screen, such as an item's name and tooltip in an open inventory. Making the agent hover just to read it would be pointless, so it counts as visible.

- a height grid of the ground in view, built only from what the screen shows (the user, 2026-10-11). Rays go from the camera through a fixed grid of screen points and stop at the first thing they meet, so nothing hidden can reach the grid. Each cell gives the ground height relative to the agent's feet, in half blocks, with a trailing `?` where the rays only prove bounds and `?` alone where they reach nothing. It is optional, off by default, and switched per run so its effect can be measured. With `--no-grid-names` it carries heights only, never block names or labels such as "danger". By default with the grid, each cell may carry the display name of what is on top of its column, and a cell whose top is a fluid shows its name in place of a height ("Height-grid names" below). Geometry, ranges and wire format: `mod/README.md` ("Height grid").

- the crosshair target: the name of the block or entity under the crosshair, and its distance up to 12 blocks; past 12 blocks, the name only (the user, 2026-10-11);
- entities in view, by kind, direction and distance (the user, 2026-10-11).

These two, like the height grid, are optional and switched per run.

Not allowed:

- coordinates, facing as numbers, or anything from the debug screen;
- what block or entity is where in the world (a hook must not reveal hidden world state), including anything behind other blocks, out of view or in unloaded chunks;
- exact distances, mob health, entity ids, server state, RCON output, telemetry;
- facts computed from hidden state (paths, reach, rays that pass through or behind what is drawn).

The objective, the user's messages and the agent's own past actions, reasons and notes are allowed as before. The agent may also keep numeric estimates built only from its own inputs, such as a heading summed from its own look turns or a distance estimated from how long it held a movement key (the user, 2026-10-10). A human couldn't track them this precisely, but that isn't a real advantage over human play. These estimates must come from the commands the agent sent, never from game state, and they drift when a move is blocked; treat them as estimates. Privileged data may still be used to build scenes and to score runs, never as model input.

## Height-grid names

The user approved names on 2026-10-19 and made them the default with the grid on 2026-10-20. A fluid surface stops a ray but gives no height, so a lava or water cell read only `?`, which a player seeing the pool would find misleading. The crosshair already names one point of the screen by the block's display name; each grid cell is named the same way.

- By default with the height grid, each cell may carry the English display name of the block or fluid the grid's rays met in that column. `--no-grid-names` turns names off; the grid itself stays off by default. The effect is measured per run and the manifest records it.
- The name rules are the crosshair's: the display name, matching `^[A-Za-z][A-Za-z '-]{0,47}$`, never sent otherwise. A block the game does not draw is never named. Fluids are `Water` and `Lava`. Labels such as "danger" stay forbidden. A name comes only from what the screen draws.
- One name per cell: the highest point where any ray ended in that column, on a block face not seen from below, or on a fluid surface. An entity never gives a name.
- A cell whose top is a fluid shows just its name, with no height and no `?`. The mod decides this, since it knows what stopped the ray.
- With names off, nothing changes: the bridge answer is byte for byte what it was.

The remaining rules (ties, text format, wire shape) are in `mod/README.md` ("Names").

## Consequences

Screen and HUD state from the client mod can route input (instinct or movement in the world, the GUI controller in menus) and can go into model requests as text hints. GUI input may name a point or an inventory slot that the mod turns into the same click (ADR-0039). Chat messages arrive as events when they're received, not as screen hints (ADR-0024). Every new input field must respect the fair-play limit and the bans above.

## Evidence

the rules list of 2026-10-09 (`git show cc21cc1:docs/OWNER_RULES.md`), docs/AGENT_DESIGN.md. Height-grid names: `mod/README.md` ("Height grid", "Crosshair"), `mod/src/main/kotlin/dev/lamo/ColumnNames.kt`, `agent-ts/src/height-grid.ts`.
