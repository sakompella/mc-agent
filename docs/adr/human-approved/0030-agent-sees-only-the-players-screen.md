# 0030. The agent gets only what is on the player's screen

- Status: accepted (amended twice on 2026-10-10, twice on 2026-10-11 and on 2026-10-19 with height-grid names)
- Date: 2026-10-09
- Approved by: the user, original brief (2026-10-07); amended by the user 2026-10-10, 2026-10-11 and 2026-10-19 (height-grid names, first written as ADR-0041 and merged into this one)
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

- a height grid of the ground in view, built only from what the screen shows (the user, 2026-10-11). Rays go from the camera through a fixed grid of screen points and stop at the first thing they meet, so nothing hidden can reach the grid. The grid is five block columns wide and, by default, five deep, in front of the block the agent stands in, along the block axis nearest its facing, with that offset given rounded to 15°. A switch, off by default, makes it reach up to 10 columns ahead from the same rays. Cells beyond where the rays reach (12 blocks, less in fog) read `?`, and far cells are sparser than near ones. Each cell gives the ground height relative to the agent's feet: exact where a ray landed on the top or where the proven lower and upper bounds meet, otherwise the bounds the rays prove (a side face gives a lower bound, empty space a ray crossed gives an upper bound), marked with a trailing `?`, or `?` alone where no ray came near. It is optional, off by default, and switched per run so its effect can be measured. Heights are in half blocks, so slabs and stairs read as `+0.5`. Things that are drawn but can be walked through, such as grass and flowers, and entities, block rays like anything else drawn but give no height. Without its names switch it carries heights only, never block names or labels such as "danger". With the names switch, each cell may carry the display name of what is on top of its column, and a cell whose top is a fluid shows its name in place of a height ("Height-grid names" below, from ADR-0041).

- the crosshair target: the name of the block or entity under the crosshair, and its distance up to 12 blocks; past 12 blocks, the name only (the user, 2026-10-11);
- entities in view, by kind, direction and distance (the user, 2026-10-11).

These two, like the height grid, are optional and switched per run.

Not allowed, because it isn't on the screen:

- coordinates, facing as numbers, or anything from the debug screen;
- what block or entity is where in the world (the agent sees the world only as pixels), including anything behind other blocks, out of view or in unloaded chunks;
- exact distances, mob health, entity ids, server state, RCON output, telemetry;
- facts computed from hidden state (paths, reach, rays that pass through or behind what is drawn).

The objective, the user's messages and the agent's own past actions, reasons and notes are allowed as before. The agent may also keep numeric estimates built only from its own inputs, such as a heading summed from its own look turns or a distance estimated from how long it held a movement key (the user, 2026-10-10). A human couldn't track them this precisely, but that isn't a real advantage over human play. These estimates must come from the commands the agent sent, never from game state, and they drift when a move is blocked; treat them as estimates. Privileged data may still be used to build scenes and to score runs, never as model input.

## Height-grid names

(The user, 2026-10-19; first written as ADR-0041.) The height grid gives each cell a ground height, built from what the screen shows. A fluid surface stops a ray but gives no height, so a lava or water cell reads only `?` and the model cannot tell it from an unseen cell. A player sees the lava, and a `?` beside a visible pool misleads. The crosshair already names one point of the screen, in English, by the block's display name. The user proposed naming each grid cell the same way.

On runs that switch it on, each cell may carry the English display name of the block or fluid the grid's rays met in that column. It is a separate switch, off by default, and it needs the height grid. The name rules are the crosshair's: the display name, matching `^[A-Za-z][A-Za-z '-]{0,47}$`, never sent otherwise. A block the game does not draw (barrier, structure void) is never named. Fluids are named `Water` and `Lava`, as the crosshair names them. Labels such as "danger" stay forbidden. A name comes only from what the screen draws.

Design decisions:

- **One name per cell: the highest point where any ray ended in that column, on a block face not seen from below, or on a fluid surface.** A face seen from below (a roof, a ceiling, the underside of leaves) never names a column, as it gives no height. The height describes the top of the ground, and the highest drawn thing met is what a player sees on top of that column. It is deterministic and does not depend on how many rays a near column gets, which a majority vote would. Plants met above the ground name the plant; that is what is drawn.
- **An entity never gives a name.** The grid's entity boxes are conservative masks, inflated by 0.5 blocks, not drawn surfaces, and entities have their own read. A cell whose rays met only an entity, or nothing, has no name and keeps its height text.
- **A name that fails the pattern, or an undrawn block, is left out of that cell.** The grid is still sent. The next highest named end in the column gives the name.
- **A cell whose top is a fluid surface shows just its name.** When the highest ray end in a column (the rule above) is a fluid's surface, the cell has no height and no `?`: its height entry is null and its name, such as `Lava`, says what it is. The reason is practical use: a `?` beside a visible pool misleads, and the name is what the screen shows. The mod decides this, since it knows what stopped the ray; the agent never tests names. Every other cell is as before.
- **With names off, nothing changes.** Names are computed from the same rays in the same read, and never change a height. The bridge adds `names`, and the null heights, only when asked with `names=1`; without it the answer is byte for byte what it was, fluids give no height and read `?`, and the agent's requests are unchanged.
- **The text is plain.** A cell reads as its height, then its name, such as `0 Grass Block`, or as its name alone, such as `Lava`, with `|` between cells. A short legend sentence says so. About 100 more tokens beside a picture is cheap, and a misread legend would spoil the measurement.

The effect of names on play is measured, as for the height grid: the switch is per run (`--grid-names`) and the run manifest records it.

## Consequences

Screen and HUD state from the client mod can route input (instinct or movement in the world, the GUI controller in menus) and can go into model requests as text hints. For now the GUI is still operated by a model from the frame; hints are extra information, not an API that operates menus for it. Chat messages arrive as events when they're received, not as screen hints (ADR-0024). Every new input field must be checked against the two lists above; a field that is on screen only sometimes is sent only while it is on screen.

## Evidence

the rules list of 2026-10-09 (`git show cc21cc1:docs/OWNER_RULES.md`), docs/AGENT_DESIGN.md. Height-grid names: `mod/README.md` ("Height grid", "Crosshair"), `mod/src/main/kotlin/dev/lamo/ColumnNames.kt`, `agent-ts/src/height-grid.ts`.
