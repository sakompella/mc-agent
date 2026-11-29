# 0052. Relaxed sight: an `around` read behind `agent.sight`, on by default

- Status: accepted
- Date: 2026-11-22
- Approved by: Aditya, 2026-11-22 ("we can take 360 deg sight"), for the switch; and, the same day (14:44 PT), as the default; the ADR as written, Aditya, 2026-11-29

## Context

ADR-0030 limits every read to what a player's screen shows, so an agent that wants to know what is behind it has to turn and look, and each turn costs a step. YC's harness and the Mineflayer report (`.audit/reports/mineflayer-viability.md`) both give the agent sight in all directions within a radius, with no field of view, which saves those turns for experiments where looking around is not what is being measured. A player with a screen and a mouse can always turn, so this is a relaxation, not a fair-play rule.

## Decision

- **A read.** `around`, served by the mod at `GET /around?frame=N` from the client's own world state: the blocks and entities in every direction that a ray from the player's eyes reaches within 48 blocks, through the block shapes the game draws, lit enough to make out. Per block id the nearest 3 places (at least 3 blocks apart), at most 64 ids; per entity kind the nearest 4, at most 16 kinds. Each place has its distance to a tenth, the camera turn that puts the crosshair on it, and, in the SDK, a heading (`ahead`, `behind-left`, ...) and `up` or `down`. With `agent.coordinates` also where it is from the world spawn. The allow-list is `Around.kt`; the mod keeps the scan for half a second and costs about 5 ms a read (`mod/README.md`, "Around").
- **A switch.** `agent.sight: "screen" | "around"` in the run spec, default `around` (Aditya, 2026-11-22). `around` adds the `around` read to the run's `reads`; `screen` leaves it off. The spec's conditions digest covers it and the manifest records `switches.around`, so runs compare only with runs of the same sight. A run that says `agent.sight: "screen"` keeps ADR-0030's rule whole. ADR-0030 is human-approved; it carries one added line pointing here, and its rule is otherwise unchanged. The `program run` command, which has no spec, takes the default sight.
- **Knowing is not acting.** The read gives positions and directions; nothing the agent can call takes a block or an entity from it. Breaking, placing, using and attacking still land only on what the crosshair meets, within the game's reach, as in the game. To act on something it knows only from `around`, the agent turns until the crosshair is on it and walks until it is within reach. `bot.gather` does that: with `around` it finds its block in any direction, turns to it, walks, and mines only once the crosshair is on it. Tests check that a block and an entity known only from `around` are neither mined nor hit until the crosshair is on them.
- **State text.** With `around` the `State:` text has a line naming the nearest useful blocks (ores, logs and stems, water, lava, crafting table, furnace, chest) and the nearest of each entity kind, with a heading and distance: `around: iron_ore 14 behind-left down, oak_log 6 right, zombie 5 behind`. It comes before the hotbar, inventory and surfaces lines, so the text's length limit cuts those first; with nothing useful in sight there is no line.
- **Facing word, in every run.** The `camera` of the state text carries the compass word of its yaw (`camera yaw 92.0 (west) pitch 10.0`), in eight sectors of 45 degrees with 0 south, 90 west, -90 east and 180 north. It is not behind the switch: the yaw already gives it, and a player is shown which way they face by the sun and the terrain.

## Consequences

- An `around` run can find a tree or an ore behind it with no turns. It is a different condition from a `screen` run and its results are not compared with one. Runs from before the default changed have the digest of a spec with no `sight`, which is `screen` in effect.
- Leaves stand between a player and a log. `bot.gather` breaks them (any `*_leaves`, and no other block) when the crosshair is on one on the line to its block, then goes on to the log; the rule that an input lands only on what the crosshair meets is unchanged.
- The mod does more work per frame while a client asks for `around`; no other run pays for it.
- A game update that changes how blocks are drawn changes what a ray reaches; `LevelVoxels` is shared with the other reads, so they change together.
