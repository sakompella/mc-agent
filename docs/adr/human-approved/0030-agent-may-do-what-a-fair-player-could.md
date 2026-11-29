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
- Amended by Aditya, 2026-10-29: an observation's frame and screen are drawn after the latest client tick (#214).
- Stale facts fixed by an agent, 2026-10-29: the grid's default and its names (no `--no-grid-names`), and `aim` in rule 4 of "Structured reads".
- Amended by Aditya, 2026-10-29 (approved by Aditya, 2026-10-29; text first, ADR-0047): the Context sentence on pixels, the frame listed last among the allowed examples, and the Consequences sentence on text. The file is renamed to match its title; the fairness rule is unchanged.
- Stale fact fixed by an agent, 2026-11-15: the whole inventory is read at any moment (Aditya's decision, 2026-10-29), not only in the menus that draw it; and the frame line names the run switch that withholds images (ADR-0047).
- Amended by an agent on Aditya's instruction of 2026-11-21: a run spec's `agent.coordinates`, off by default, gives the run the feet's position from the world spawn the run starts at (the `coordinates` read), a test switch behind which the coordinates ban does not hold; production runs keep the ban. Entities in view carry their distance in whole blocks up to twelve, as the crosshair does, and blocks, items and entities are named by their game id without the namespace (`oak_log`, `zombie`) in place of their display names.
- Amended by an agent on Aditya's instruction of 2026-11-22: the cause of each hit the player takes (a closed list of words from the damage type) and, when a frame showed it, what hit the player, its distance up to twelve blocks and the third of the screen it was in. A player sees the hit by the red tilt of the screen and the subtitles, and sees the attacker when it is in view; nothing beyond that goes out.
- Amended by an agent on Aditya's instruction of 2026-11-22: the visible block surfaces read (`visibleSurfaces`) is on by default in every run, the way the crosshair target, entities in view and height grid are; a run spec's `agent.reads` can leave it out. A run's sight is `around` by default (ADR-0052): a relaxation of the "drawn on screen" rule for the `around` read only; `agent.sight: "screen"` keeps this ADR's rule whole.
- Amended by Aditya, 2026-11-29: the near ground goes to the model, not only to the guards: the state text's ground line names the hazards the guards stop for ("Near ground").
- See ADR-0047 (ai-approved): the agent plays from text first, frames still available (Aditya, 2026-10-29).

## Context

The project tests whether a model can play Minecraft like a person. The agent reads what is on screen mostly as structured text, with the frame beside it (ADR-0047); neither pixels nor text is the capability limit. Extra client hooks can save slow or pointless interactions without giving the agent hidden information.

## Decision

The agent may do what a human player could do in most fair situations, even if it needs extra mod hooks and code. Prefer a more capable agent over a strict keyboard-and-mouse-only interface.

Any F3 or F3-style information is blocked, coordinates included. Nothing privileged, including RCON, telemetry or server state, goes into a model request. Client hooks must respect those limits; the permission to add hooks does not permit hidden world information.

Allowed examples:

- which screen is open (the game world, inventory, a container, crafting, chat, the death screen, a menu) and its title;
- the HUD as shown: health, hunger, armor, air, experience level;
- the hotbar while it is drawn (the game world or chat in front, the HUD not hidden, not in spectator mode), with every observation: its nine stacks, each by the name an open menu's slots give it and its count, the item's durability bar as the fraction drawn only while the bar is drawn, and the selected slot (the user, 2026-10-28: "run hotbar read cmds + events", after the T13 run analysis showed 23 inventory checks spent learning what the hotbar showed). It passes the four tests of "Structured reads": it is drawn in every such frame; a player sees each stack's icon, count and bar at a glance and learns its name by selecting it or opening the inventory, so nothing is more precise than what is drawn; it is no coordinate, facing or debug data; and it changes no input. It carries no enchantments, NBT or exact damage;
- the player's whole inventory as its screen (key E) shows it, with every observation, open or not: a player can open it at any moment at no cost (Aditya, 2026-10-29);
- container contents while that screen is open;
- chat and system messages while they are on screen, such as death messages;
- information a player would get by hovering the mouse over something already on screen, such as an item's name and tooltip in an open inventory. Making the agent hover just to read it would be pointless, so it counts as visible.

- a height grid of the ground in view, built only from what the screen shows (the user, 2026-10-11). Rays go from the camera through a fixed grid of screen points and stop at the first thing they meet, so nothing hidden can reach the grid. The grid is five block columns wide and, by default, five deep, in front of the block the agent stands in, along the block axis nearest its facing, with that offset given rounded to 15°. A switch, off by default, makes it reach up to 10 columns ahead from the same rays. Cells beyond where the rays reach (12 blocks, less in fog) read `?`, and far cells are sparser than near ones. Each cell gives the ground height relative to the agent's feet: exact where a ray landed on the top or where the proven lower and upper bounds meet, otherwise the bounds the rays prove (a side face gives a lower bound, empty space a ray crossed gives an upper bound), marked with a trailing `?`, or `?` alone where no ray came near. It is switched per run so its effect can be measured, and on by default (below). Heights are in half blocks, so slabs and stairs read as `+0.5`. Things that are drawn but can be walked through, such as grass and flowers, and entities, block rays like anything else drawn but give no height. It never carries labels such as "danger". With the grid, each cell may carry the game id of what is on top of its column, and a cell whose top is a fluid shows its id in place of a height ("Height-grid names" below).

- the crosshair target: the name of the block or entity under the crosshair, and its distance up to 12 blocks; past 12 blocks, the name only (the user, 2026-10-11);
- entities in view, by kind and the box of the frame each one's visible part covers, which also gives its apparent size; no distance or direction in the world (the user, 2026-10-11; boxes under rule 2 of "Structured reads", 2026-10-25).

- the camera's pitch and yaw, in degrees to a tenth, with every observation (the user, 2026-10-26: "just ship both", after a look began reporting the turn it made). A player can roughly tell where they are looking, and agents already infer it from frames; the free-play agent blamed missing orientation for most of its deaths. These two numbers are an exception to the F3 ban below. Unlike the reads below, they are always on. The same absolute angles extend to aiming: `aim` points the camera at an absolute yaw and pitch, which the client turns to from wherever it points when it applies it (the user, 2026-10-28: "add absolute aiming in"). It reveals nothing the observation does not already give.
- where the player's feet are within their block, x, y and z each mod 1 to a hundredth, with every observation (the user, 2026-10-26: "relative position, without drift"). With the displacement a move reports (ADR-0044) it lets code know where it is relative to where it started, as a human roughly does, without the rounding drift of summed displacements alone. It never gives the block coordinates, so where the player is in the world stays unknown. It is the other exception to the F3 ban, and always on.
- the rendered frame, available beside the text reads unless the run spec turns images off (`agent.frames`, ADR-0047).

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
4. Input stays human-like (relative looks, aims at an absolute pitch and yaw, bounded moves), so a read cannot become a superhuman aimbot on its own.

## Height-grid names

The user approved names on 2026-10-19 and made them the default with the grid on 2026-10-20. A fluid stops a ray but gives no height, so without names a lava or water cell reads `?`, and a `?` beside a pool the player can see misleads.

With the height grid, each cell may carry the game id (without the namespace) of the highest drawn block or fluid the grid's rays met on top of its column. The rules are the crosshair's: the game id only, matching `^[a-z][a-z0-9_]{0,47}$`; fluids are `water` and `lava`; a block the game does not draw (barrier, structure void) is never named, and an entity never names a cell. A cell whose top is a fluid gives its name in place of a height. Names never change a height, and labels such as "danger" stay forbidden. A name comes only from what the screen draws. The agent always gets names with the grid; the heights-only form was measured against them (2026-10-18 A/B). How the mod picks each name is in `mod/README.md` ("Height grid", "Names").

## Near ground

The user approved, on 2026-11-22, a read of the ground and fluids in the cells the player would step into next, whatever the camera's pitch: the grid's rays reach those cells only with the camera tilted down, so a level camera leaves a pit or a pool beside the player unread. The mod reads the client's world for the block under the feet and, along each of the four ways the move keys walk, the columns 1 to 3 blocks away. A cell says only the height of the ground the feet would stand on there, from the feet, in the grid's half-block text (or an upper bound when the column holds no ground within 8 blocks below), and the game id of the first fluid in the column (`water` or `lava`). It gives no coordinates and no other block name, and no label such as "danger" or "pit". It is part of the height grid read, asked for with `near=1` with every grid the SDK reads. The SDK's lava, water and drop guards use it, and the state text's ground line names the same hazards the guards stop for, with the depth of a drop. Where it is in `mod/README.md` ("Near ground").

## Consequences

The client draws frames on demand (ADR-0004). An observation's frame is one drawn after the latest client tick, so it never predates an input the client applied, and its screen and HUD state are read as that frame was captured, so the text describes the picture. A picture drawn for no input or reader can be up to a baseline period old; asking for a frame makes a fresh one.

Screen, HUD and hotbar state from the client mod can route input and can go into model requests as text; it is what the agent reads first. GUI input may name a point or an inventory slot that the mod turns into the same click (ADR-0039), and only on an item menu: the mod refuses a click on the death, pause, chat, title, options, world-select and multiplayer screens, so agent input cannot reach settings or leave the game. Chat messages arrive as events when they're received, not as screen hints (ADR-0024). Every new input field must respect the fair-play limit and the bans above.

## Evidence

the rules list of 2026-10-09 (`git show cc21cc1:docs/OWNER_RULES.md`), `docs/AGENT_DESIGN.md` at tag `controller-agent-final`. Height-grid names: `mod/README.md` ("Height grid", "Crosshair"), `mod/src/main/kotlin/dev/lamo/ColumnNames.kt`, `sandbox/src/bridge/height-grid.ts`.
