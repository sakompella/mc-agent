# 0030. The agent may do what a human player could do fairly

- Status: accepted
- Approved: the user, 2026-11-30

## Context

The project tests whether a model can play Minecraft like a person. The agent reads what is on screen mostly as structured text, with the frame beside it (ADR-0047); neither pixels nor text is the capability limit. Extra client hooks can save slow or pointless interactions without giving the agent hidden information.

## Decision

The agent may do what a human player could do in most fair situations, even if it needs extra mod hooks and code. Prefer a more capable agent over a strict keyboard-and-mouse-only interface.

Any F3 or F3-style information is blocked, coordinates included. Nothing privileged, including RCON, telemetry or server state, goes into a model request. Client hooks must respect those limits; the permission to add hooks does not permit hidden world information.

Blocks, items and entities are named by their game id without the namespace (`oak_log`, `zombie`), not by their display names.

Allowed examples:

- which screen is open (the game world, inventory, a container, crafting, chat, the death screen, a menu) and its title;
- the HUD as shown: health, hunger, armor, air, experience level;
- the hotbar while it is drawn (the game world or chat in front, the HUD not hidden, not in spectator mode), with every observation: its nine stacks, each by its game id and its count, the item's durability bar as the fraction drawn only while the bar is drawn, and the selected slot. It passes the four tests of "Structured reads": it is drawn in every such frame; a player sees each stack's icon, count and bar at a glance and learns its name by selecting it or opening the inventory, so nothing is more precise than what is drawn; it is no coordinate, facing or debug data; and it changes no input. It carries no enchantments, NBT or exact damage;
- the player's whole inventory as its screen (key E) shows it, with every observation, open or not: a player can open it at any moment at no cost;
- container contents while that screen is open;
- chat and system messages while they are on screen, such as death messages;
- information a player would get by hovering the mouse over something already on screen, such as an item's name and tooltip in an open inventory. Making the agent hover just to read it would be pointless, so it counts as visible;
- the cause of each hit the player takes, a word from a closed list derived from the damage type, and, when a frame showed it, what hit the player, its distance in whole blocks up to 12 and the third of the screen it was in. A player sees a hit by the red tilt of the screen and the subtitles, and sees the attacker when it is in view; nothing beyond that goes out.

- a height grid of the ground in view, built only from what the screen shows. Rays go from the camera through a fixed grid of screen points and stop at the first thing they meet, so nothing hidden can reach the grid. The grid is five block columns wide and, by default, five deep, in front of the block the agent stands in, along the block axis nearest its facing, with that offset given rounded to 15°. A switch, off by default, makes it reach up to 10 columns ahead from the same rays. Cells beyond where the rays reach (12 blocks, less in fog) read `?`, and far cells are sparser than near ones. Each cell gives the ground height relative to the agent's feet: exact where a ray landed on the top or where the proven lower and upper bounds meet, otherwise the bounds the rays prove (a side face gives a lower bound, empty space a ray crossed gives an upper bound), marked with a trailing `?`, or `?` alone where no ray came near. Heights are in half blocks, so slabs and stairs read as `+0.5`. Things that are drawn but can be walked through, such as grass and flowers, and entities, block rays like anything else drawn but give no height. It never carries labels such as "danger". Each cell may carry the game id of what is on top of its column, and a cell whose top is a fluid shows its id in place of a height ("Height-grid names" below). The grid also reads the near ground ("Near ground" below).

- the crosshair target: the name of the block or entity under the crosshair, and its distance up to 12 blocks; past 12 blocks, the name only;
- entities in view, by kind, the box of the frame each one's visible part covers, which also gives its apparent size, and its distance in whole blocks up to 12, as the crosshair gives it; no direction in the world (boxes under rule 2 of "Structured reads");
- the visible block surfaces: patches of block and fluid surface the frame shows legibly, by game id and the box of the frame each covers, with the camera turn to each and its distance in whole blocks up to 12 (`mod/README.md`, "Visible surfaces");
- the item a dropped item in view is, by its item's game id, when its visible box spans at least 12 source-frame pixels on its smaller side and it is lit as a visible surface must be (`itemNames`, `mod/README.md`, "Entities in view");
- the action cues the frame draws: a crack on the block under the crosshair, the attack indicator, full-screen overlays, an open furnace's flame and arrow, and action bar and title text (`screenCues`, `mod/README.md`, "Screen cues");
- the subtitles: the caption rows the game's subtitle overlay draws, by text and arrow, as a player with subtitles on sees them; the client turns subtitles on while the read is asked for (`subtitles`, `mod/README.md`, "Subtitles").

- the camera's pitch and yaw, in degrees to a tenth, with every observation. A player can roughly tell where they are looking, and agents already infer it from frames; the free-play agent blamed missing orientation for most of its deaths. These two numbers are an exception to the F3 ban. Unlike the reads below, they are always on. The same absolute angles extend to aiming: `aim` points the camera at an absolute yaw and pitch, which the client turns to from wherever it points when it applies it. It reveals nothing the observation does not already give.
- where the player's feet are within their block, x, y and z each mod 1 to a hundredth, with every observation. With the displacement a move reports (ADR-0044) it lets code know where it is relative to where it started, as a human roughly does, without the rounding drift of summed displacements alone. It never gives the block coordinates, so where the player is in the world stays unknown. It is the other exception to the F3 ban, and always on.
- the rendered frame, available beside the text reads unless the run spec turns images off (`agent.frames`, ADR-0047).

The crosshair target, entities in view, the height grid and the visible surfaces are switched per run in the run spec's `agent.reads` (`entities`, `crosshair`, `heightGrid`, `visibleSurfaces`), all on by default; a spec can name fewer, and `reads: []` turns them all off. `itemNames`, `screenCues` and `subtitles` are on only when a spec names them. The switches let each read's effect be measured. The broker permits exactly the selected reads; the manifest and trial description record each selection. Entities are limited to those the frame draws, with a visible box at least 8 source-frame pixels on its smaller side, at most 8 boxes, largest first. There is no distance cap beyond the game's own drawn range; the distance is given only up to 12 blocks. The pixel minimum omits entities too small to identify rather than naming things a player cannot reasonably identify. See the 2026-10-26 measurement.

A run's sight is `around` by default (ADR-0052). That relaxes the rule that a read describes only what is drawn on screen, for the `around` read only; `agent.sight: "screen"` keeps this ADR's rule whole.

A run spec's `agent.coordinates`, off by default, gives the run the feet's position from the world spawn the run starts at (the `coordinates` read). It is a test switch behind which the coordinates ban does not hold; production runs keep the ban.

Not allowed:

- coordinates (beyond the in-block position), facing as numbers other than the camera's pitch and yaw, or anything else from the debug screen;
- what block or entity is where in the world (a hook must not reveal hidden world state), including anything behind other blocks, out of view or in unloaded chunks;
- exact distances, mob health, entity ids, server state, RCON output, telemetry;
- facts computed from hidden state (paths, reach, rays that pass through or behind what is drawn).

The objective, the user's messages and the agent's own past actions, reasons and notes are allowed. The agent may also keep numeric estimates built only from its own inputs, such as a heading summed from its own look turns or a distance estimated from how long it held a movement key. A human couldn't track them this precisely, but that isn't a real advantage over human play. These estimates must come from the commands the agent sent, never from game state, and they drift when a move is blocked; treat them as estimates. Privileged data may still be used to build scenes and to score runs, never as model input.

### Structured reads

The agent may get structured data about what is on screen, added one read at a time as papercut reports show something is missing; the user approves each new read. Every read must pass all of these:

1. It describes what is visible on screen in that frame: drawn, in view and not behind other blocks. Nothing off-screen, occluded or in unloaded chunks.
2. A normal, possibly skilled, player could reasonably get it from what is visible. Values are no more precise than a player can judge: screen positions and apparent sizes rather than block distances, and coarse buckets where a player only estimates.
3. It is never coordinates, facing as numbers or debug-screen data (beyond the camera's pitch and yaw and the in-block position above). This is stricter than a vanilla player, who can press F3, and is deliberate.
4. Input stays human-like (relative looks, aims at an absolute pitch and yaw, bounded moves), so a read cannot become a superhuman aimbot on its own.

### Height-grid names

A fluid stops a ray but gives no height, so without names a lava or water cell reads `?`, and a `?` beside a pool the player can see misleads.

With the height grid, each cell may carry the game id (without the namespace) of the highest drawn block or fluid the grid's rays met on top of its column. The rules are the crosshair's: the game id only, matching `^[a-z][a-z0-9_]{0,47}$`; fluids are `water` and `lava`; a block the game does not draw (barrier, structure void) is never named, and an entity never names a cell. A cell whose top is a fluid gives its name in place of a height. Names never change a height, and labels such as "danger" stay forbidden. A name comes only from what the screen draws. The agent always gets names with the grid; the heights-only form was measured against them (2026-10-18 A/B). How the mod picks each name is in `mod/README.md` ("Height grid", "Names"; `ColumnNames.kt`).

### Near ground

The grid's rays reach the cells the player would step into next only with the camera tilted down, so a level camera leaves a pit or a pool beside the player unread. The near ground reads the ground and fluids in those cells, whatever the camera's pitch. The mod reads the client's world for the block under the feet and, along each of the four ways the move keys walk, the columns 1 to 3 blocks away. A cell says only the height of the ground the feet would stand on there, from the feet, in the grid's half-block text (or an upper bound when the column holds no ground within 8 blocks below), and the game id of the first fluid in the column (`water` or `lava`). It gives no coordinates and no other block name, and no label such as "danger" or "pit". It is part of the height grid read, asked for with `near=1` with every grid the SDK reads. The SDK's lava, water and drop guards use it (ADR-0022), and the state text's ground line names the same hazards the guards stop for, with the depth of a drop. Where it is in `mod/README.md` ("Near ground").

## Consequences

The client draws frames on demand (ADR-0004). An observation's frame is one drawn after the latest client tick, so it never predates an input the client applied, and its screen and HUD state are read as that frame was captured, so the text describes the picture (#214). A picture drawn for no input or reader can be up to a baseline period old; asking for a frame makes a fresh one.

Screen, HUD and hotbar state from the client mod can route input and can go into model requests as text; it is what the agent reads first. GUI input may name a point or an inventory slot that the mod turns into the same click (ADR-0039), and only on an item menu: the mod refuses a click on the death, pause, chat, title, options, world-select and multiplayer screens, so agent input cannot reach settings or leave the game. Chat messages arrive as events when they're received, not as screen hints (ADR-0024). Every new input field must respect the fair-play limit and the bans above.

The earlier rule set and design are at tag `controller-agent-final` (`docs/AGENT_DESIGN.md`).
