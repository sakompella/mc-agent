# 0030. The agent gets only what is on the player's screen

- Status: accepted (amended twice on 2026-10-10 and twice on 2026-10-11)
- Date: 2026-10-09
- Approved by: the user, original brief (2026-10-07); amended by the user 2026-10-10, 2026-10-11 and 2026-10-19 (ADR-0041)
- Moved from ADR-0001 on 2026-10-15 at the user's request. The decision is unchanged; only the wording around it is new.

## Context

The project tests whether a model can play Minecraft like a person. The first rule was screenshot-only: everything the agent knows had to come from pixels. On 2026-10-10 the user relaxed how information may be obtained, not what information is allowed: parsing the screen with a model is slow and not more honest than reading the same thing from the client.

## Decision

A model may receive only information that is visible on the player's screen at that moment, at normal settings, with no debug screen (F3). Where it comes from does not matter: the `lamo` client mod may read it from game internals instead of a model reading it from pixels.

Allowed, because a player reads it off the screen:

- the rendered frame;
- which screen is open (the game world, inventory, a container, crafting, chat, the death screen, a menu) and its title;
- the HUD as shown: health, hunger, armor, air, experience level. The hotbar is on screen too, but for now it stays in the frame only, with no text hint;
- inventory and container contents while that screen is open;
- chat and system messages while they are on screen, such as death messages;
- information a player would get by hovering the mouse over something already on screen, such as an item's name and tooltip in an open inventory. Making the agent hover just to read it would be pointless, so it counts as visible.

- a height grid of the ground in view, built only from what the screen shows (the user, 2026-10-11). Rays go from the camera through a fixed grid of screen points and stop at the first thing they meet, so nothing hidden can reach the grid. The grid is 5 by 5 block columns in front of the block the agent stands in, along the block axis nearest its facing, with that offset given rounded to 15°. Each cell gives the ground height relative to the agent's feet: exact where a ray landed on the top or where the proven lower and upper bounds meet, otherwise the bounds the rays prove (a side face gives a lower bound, empty space a ray crossed gives an upper bound), marked with a trailing `?`, or `?` alone where no ray came near. It is optional, off by default, and switched per run so its effect can be measured. Heights are in half blocks, so slabs and stairs read as `+0.5`. Things that are drawn but can be walked through, such as grass and flowers, and entities, block rays like anything else drawn but give no height. It carries heights only, never block names or labels such as "danger". ADR-0041 amends this: on runs that switch it on, cells may carry names, and a cell whose top is a fluid shows its name in place of a height.

- the crosshair target: the name of the block or entity under the crosshair, and its distance up to 12 blocks; past 12 blocks, the name only (the user, 2026-10-11);
- entities in view, by kind, direction and distance (the user, 2026-10-11).

These two, like the height grid, are optional and switched per run.

Not allowed, because it isn't on the screen:

- coordinates, facing as numbers, or anything from the debug screen;
- what block or entity is where in the world (the agent sees the world only as pixels), including anything behind other blocks, out of view or in unloaded chunks;
- exact distances, mob health, entity ids, server state, RCON output, telemetry;
- facts computed from hidden state (paths, reach, rays that pass through or behind what is drawn).

The objective, the user's messages and the agent's own past actions, reasons and notes are allowed as before. The agent may also keep numeric estimates built only from its own inputs, such as a heading summed from its own look turns or a distance estimated from how long it held a movement key (the user, 2026-10-10). A human couldn't track them this precisely, but that isn't a real advantage over human play. These estimates must come from the commands the agent sent, never from game state, and they drift when a move is blocked; treat them as estimates. Privileged data may still be used to build scenes and to score runs, never as model input.

## Consequences

Screen and HUD state from the client mod can route input (movement controller in the world, GUI controller in menus) and can go into model requests as text hints. For now the GUI is still operated by a model from the frame; hints are extra information, not an API that operates menus for it. Chat messages are planned to arrive as events when they're received, instead of as screen hints. Every new input field must be checked against the two lists above; a field that is on screen only sometimes is sent only while it is on screen.

## Evidence

the rules list of 2026-10-09 (`git show cc21cc1:docs/OWNER_RULES.md`), docs/AGENT_DESIGN.md
