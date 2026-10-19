# 0041. Height-grid cells may carry names

- Status: accepted
- Date: 2026-10-19
- Approved by: the user, 2026-10-19. Written by an agent at the user's request for the idea. Amends ADR-0030.

## Context

The height grid gives each cell a ground height, built from what the screen shows. A fluid surface stops a ray but gives no height, so a lava or water cell reads only `?` and the model cannot tell it from an unseen cell. A player sees the lava, and a `?` beside a visible pool misleads. The crosshair already names one point of the screen, in English, by the block's display name. The user proposed naming each grid cell the same way.

## Decision

This amends ADR-0030's height-grid bullet in two ways, both only on runs that switch names on: its last sentence, "It carries heights only, never block names or labels such as 'danger'", and the fluid's place among things that give no height: a cell whose top is a fluid shows its name in place of a height. Everything else in that bullet stands.

On runs that switch it on, each cell may carry the English display name of the block or fluid the grid's rays met in that column. It is a separate switch, off by default, and it needs the height grid. The name rules are the crosshair's: the display name, matching `^[A-Za-z][A-Za-z '-]{0,47}$`, never sent otherwise. A block the game does not draw (barrier, structure void) is never named. Fluids are named `Water` and `Lava`, as the crosshair names them. Labels such as "danger" stay forbidden. A name comes only from what the screen draws.

Design decisions:

- **One name per cell: the highest point where any ray ended in that column, on a block face not seen from below, or on a fluid surface.** A face seen from below (a roof, a ceiling, the underside of leaves) never names a column, as it gives no height. The height describes the top of the ground, and the highest drawn thing met is what a player sees on top of that column. It is deterministic and does not depend on how many rays a near column gets, which a majority vote would. Plants met above the ground name the plant; that is what is drawn.
- **An entity never gives a name.** The grid's entity boxes are conservative masks, inflated by 0.5 blocks, not drawn surfaces, and entities have their own read. A cell whose rays met only an entity, or nothing, has no name and keeps its height text.
- **A name that fails the pattern, or an undrawn block, is left out of that cell.** The grid is still sent. The next highest named end in the column gives the name.
- **A cell whose top is a fluid surface shows just its name.** When the highest ray end in a column (the rule above) is a fluid's surface, the cell has no height and no `?`: its height entry is null and its name, such as `Lava`, says what it is. The reason is practical use: a `?` beside a visible pool misleads, and the name is what the screen shows. The mod decides this, since it knows what stopped the ray; the agent never tests names. Every other cell is as before.
- **With names off, nothing changes.** Names are computed from the same rays in the same read, and never change a height. The bridge adds `names`, and the null heights, only when asked with `names=1`; without it the answer is byte for byte what it was, fluids give no height and read `?`, and the agent's requests are unchanged.
- **The text is plain.** A cell reads as its height, then its name, such as `0 Grass Block`, or as its name alone, such as `Lava`, with `|` between cells. A short legend sentence says so. About 100 more tokens beside a picture is cheap, and a misread legend would spoil the measurement.

## Consequences

The effect of names on play is measured, as for the height grid: the switch is per run and the run manifest records it.

## Evidence

`mod/README.md` ("Height grid", "Crosshair"), `mod/src/main/kotlin/dev/lamo/ColumnNames.kt`, `agent-ts/src/height-grid.ts`, ADR-0030.
