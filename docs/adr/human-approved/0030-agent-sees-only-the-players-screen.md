# 0030. The agent may do what a human player could do fairly

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-20
- Amended by the user, 2026-10-20, with the fair-play capability limit and explicit F3 ban.
- Amended by the user, 2026-10-25: structured reads of what is on screen, and the test each must pass.
- Amended by the user, 2026-10-26: the camera's absolute pitch and yaw, an exception to the F3 ban (#203); extended to absolute aiming, 2026-10-28.
- Amended by the user, 2026-10-26: the feet's position within their block, the other exception (#210).
- Amended by the user, 2026-10-28: the hotbar is read while it is drawn.
- Amended by an agent, ai-approved, on Aditya's instruction of 2026-10-29: the crosshair target, entities in view and height grid are on by default in every run; a run spec's `agent.reads` can name fewer or none.

## Context

The project tests whether a model can play Minecraft like a person. Reading pixels is one way to do that, not the capability limit. Extra client hooks can save slow or pointless interactions without giving the agent hidden information.

## Decision

The agent may do what a human player could do in most fair situations, even if it needs extra mod hooks and code. Prefer a more capable agent over a strict keyboard-and-mouse-only interface.

Any F3 or F3-style information is blocked, coordinates included. Nothing privileged, including RCON, telemetry or server state, goes into a model request. Client hooks must respect those limits; the permission to add hooks does not permit hidden world information.

Allowed examples:

- the rendered frame;
- which screen is open (the game world, inventory, a container, crafting, chat, the death screen, a menu) and its title;
- the HUD as shown: health, hunger, armor, air, experience level;
- the hotbar while it is drawn (the game world or chat in front, the HUD not hidden, not in spectator mode), with every observation: its nine stacks, each by the name an open menu's slots give it and its count, the item's durability bar as the fraction drawn only while the bar is drawn, and the selected slot (the user, 2026-10-28: "run hotbar read cmds + events", after the T13 run analysis showed 23 inventory checks spent learning what the hotbar showed). It passes the four tests of "Structured reads": it is drawn in every such frame; a player sees each stack's icon, count and bar at a glance and learns its name by selecting it or opening the inventory, so nothing is more precise than what is drawn; it is no coordinate, facing or debug data; and it changes no input. It carries no enchantments, NBT or exact damage. The rest of the inventory is not on screen, so it stays unread outside the menus that draw it;
- inventory and container contents while that screen is open;
- chat and system messages while they are on screen, such as death messages;
- information a player would get by hovering the mouse over something already on screen, such as an item's name and tooltip in an open inventory. Making the agent hover just to read it would be pointless, so it counts as visible.

- a height grid of the ground in view, built only from what the screen shows (the user, 2026-10-11). Rays go from the camera through a fixed grid of screen points and stop at the first thing they meet, so nothing hidden can reach the grid. The grid is five block columns wide and, by default, five deep, in front of the block the agent stands in, along the block axis nearest its facing, with that offset given rounded to 15°. A switch, off by default, makes it reach up to 10 columns ahead from the same rays. Cells beyond where the rays reach (12 blocks, less in fog) read `?`, and far cells are sparser than near ones. Each cell gives the ground height relative to the agent's feet: exact where a ray landed on the top or where the proven lower and upper bounds meet, otherwise the bounds the rays prove (a side face gives a lower bound, empty space a ray crossed gives an upper bound), marked with a trailing `?`, or `?` alone where no ray came near. It is optional, off by default, and switched per run so its effect can be measured. Heights are in half blocks, so slabs and stairs read as `+0.5`. Things that are drawn but can be walked through, such as grass and flowers, and entities, block rays like anything else drawn but give no height. With `--no-grid-names` it carries heights only, never block names or labels such as "danger". By default with the grid, each cell may carry the display name of what is on top of its column, and a cell whose top is a fluid shows its name in place of a height ("Height-grid names" below).

- the crosshair target: the name of the block or entity under the crosshair, and its distance up to 12 blocks; past 12 blocks, the name only (the user, 2026-10-11);
- entities in view, by kind and the box of the frame each one's visible part covers, which also gives its apparent size; no distance or direction in the world (the user, 2026-10-11; boxes under rule 2 of "Structured reads", 2026-10-25).

- the camera's pitch and yaw, in degrees to a tenth, with every observation (the user, 2026-10-26: "just ship both", after a look began reporting the turn it made). A player can roughly tell where they are looking, and agents already infer it from frames; the free-play agent blamed missing orientation for most of its deaths. These two numbers are an exception to the F3 ban below. Unlike the reads below, they are always on. The same absolute angles extend to aiming: `aim` points the camera at an absolute yaw and pitch, which the client turns to from wherever it points when it applies it (the user, 2026-10-28: "add absolute aiming in"). It reveals nothing the observation does not already give.
- where the player's feet are within their block, x, y and z each mod 1 to a hundredth, with every observation (the user, 2026-10-26: "relative position, without drift"). With the displacement a move reports (ADR-0044) it lets code know where it is relative to where it started, as a human roughly does, without the rounding drift of summed displacements alone. It never gives the block coordinates, so where the player is in the world stays unknown. It is the other exception to the F3 ban, and always on.

The crosshair target and entities in view, like the height grid, are switched per run in the run spec's `agent.reads` (`entities`, `crosshair`, `heightGrid`), all on by default (Aditya, 2026-10-29; `reads: []` turns them off). The broker permits exactly the selected reads; the manifest and trial description record each selection. Entities are limited to those the frame draws, with a visible box at least 8 source-frame pixels on its smaller side (the user, 2026-10-26), at most 8 boxes, largest first. There is no distance cap beyond the game's own drawn range, and the distance is never reported. The pixel minimum omits entities too small to identify rather than naming things a player cannot reasonably identify. See the 2026-10-26 measurement.

Not allowed:

- coordinates (beyond the in-block position), facing as numbers other than the camera's pitch and yaw, or anything else from the debug screen;
- what block or entity is where in the world (a hook must not reveal hidden world state), including anything behind other blocks, out of view or in unloaded chunks;
- exact distances, mob health, entity ids, server state, RCON output, telemetry;
- facts computed from hidden state (paths, reach, rays that pass through or behind what is drawn).

The objective, the user's messages and the agent's own past actions, reasons and notes are allowed as before. The agent may also keep numeric estimates built only from its own inputs, such as a heading summed from its own look turns or a distance estimated from how long it held a movement key (the user, 2026-10-10). A human couldn't track them this precisely, but that isn't a real advantage over human play. These estimates must come from the commands the agent sent, never from game state, and they drift when a move is blocked; treat them as estimates. Privileged data may still be used to build scenes and to score runs, never as model input.

## Structured reads

The agent may get structured data about what is on screen, added one read at a time as papercut reports show something is missing; the user approves each new read (the user, 2026-10-25). Every read must pass all of these:

1. It describes what is visible on screen in that frame: drawn, in view and not behind other blocks. Nothing off-screen, occluded or in unloaded chunks.
2. A normal, possibly skilled, player could reasonably get it from what is visible. Values are no more precise than a player can judge: screen positions and apparent sizes rather than block distances, and coarse buckets where a player only estimates.
3. It is never coordinates, facing as numbers or debug-screen data (beyond the camera's pitch and yaw and the in-block position above). This is stricter than a vanilla player, who can press F3, and is deliberate.
4. Input stays human-like (relative looks, bounded moves), so a read cannot become a superhuman aimbot on its own.

## Height-grid names

The user approved names on 2026-10-19 and made them the default with the grid on 2026-10-20. The height grid gives each cell a ground height, built from what the screen shows. A fluid surface stops a ray but gives no height, so a lava or water cell reads only `?` and the model cannot tell it from an unseen cell. A player sees the lava, and a `?` beside a visible pool misleads. The crosshair already names one point of the screen, in English, by the block's display name. The user proposed naming each grid cell the same way.

By default with the height grid, each cell may carry the English display name of the block or fluid the grid's rays met in that column. `--no-grid-names` turns names off. The height grid itself stays off by default. The name rules are the crosshair's: the display name, matching `^[A-Za-z][A-Za-z '-]{0,47}$`, never sent otherwise. A block the game does not draw (barrier, structure void) is never named. Fluids are named `Water` and `Lava`, as the crosshair names them. Labels such as "danger" stay forbidden. A name comes only from what the screen draws.

Design decisions:

- **One name per cell: the highest point where any ray ended in that column, on a block face not seen from below, or on a fluid surface.** A face seen from below (a roof, a ceiling, the underside of leaves) never names a column, as it gives no height. The height describes the top of the ground, and the highest drawn thing met is what a player sees on top of that column. It is deterministic and does not depend on how many rays a near column gets, which a majority vote would. Plants met above the ground name the plant; that is what is drawn.
- **An entity never gives a name.** The grid's entity boxes are conservative masks, inflated by 0.5 blocks, not drawn surfaces, and entities have their own read. A cell whose rays met only an entity, or nothing, has no name and keeps its height text.
- **A name that fails the pattern, or an undrawn block, is left out of that cell.** The grid is still sent. The next highest named end in the column gives the name.
- **A cell whose top is a fluid surface shows just its name.** When the highest ray end in a column (the rule above) is a fluid's surface, the cell has no height and no `?`: its height entry is null and its name, such as `Lava`, says what it is. The reason is practical use: a `?` beside a visible pool misleads, and the name is what the screen shows. The mod decides this, since it knows what stopped the ray; the agent never tests names. Every other cell is as before.
- **With names off, nothing changes.** Names are computed from the same rays in the same read, and never change a height. The bridge adds `names`, and the null heights, only when asked with `names=1`; without it the answer is byte for byte what it was, fluids give no height and read `?`, and the agent's requests are unchanged.
- **The text is plain.** A cell reads as its height, then its name, such as `0 Grass Block`, or as its name alone, such as `Lava`, with `|` between cells. A short legend sentence says so. About 100 more tokens beside a picture is cheap, and a misread legend would spoil the measurement.

The effect of names on play is measured, as for the height grid: the switch is per run (`--no-grid-names`) and the run manifest records it.

## Consequences

Screen, HUD and hotbar state from the client mod can route input and can go into model requests as text hints. GUI input may name a point or an inventory slot that the mod turns into the same click (ADR-0039), and only on an item menu: the mod refuses a click on the death, pause, chat, title, options, world-select and multiplayer screens, so agent input cannot reach settings or leave the game. Chat messages arrive as events when they're received, not as screen hints (ADR-0024). Every new input field must respect the fair-play limit and the bans above.

## Evidence

the rules list of 2026-10-09 (`git show cc21cc1:docs/OWNER_RULES.md`), `docs/AGENT_DESIGN.md` at tag `controller-agent-final`. Height-grid names: `mod/README.md` ("Height grid", "Crosshair"), `mod/src/main/kotlin/dev/lamo/ColumnNames.kt`, `sandbox/src/bridge/height-grid.ts`.
