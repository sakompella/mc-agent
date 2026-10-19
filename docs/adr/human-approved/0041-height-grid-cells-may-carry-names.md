# 0041. Height-grid cells may carry names

- Status: proposed (needs the user's approval; it amends one clause of ADR-0030)
- Date: 2026-10-19
- Approved by: nobody yet. Written by an agent at the user's request for the idea.

## Context

The height grid gives each cell a ground height, built from what the screen shows. A fluid surface stops a ray but gives no height, so a lava or water cell reads only `?` and the model cannot tell it from an unseen cell. A player sees the lava. The crosshair already names one point of the screen, in English, by the block's display name. The user proposed naming each grid cell the same way.

## Decision

This amends only the last sentence of ADR-0030's height-grid bullet, "It carries heights only, never block names or labels such as 'danger'". Everything else in that bullet stands.

On runs that switch it on, each cell may carry the English display name of the block or fluid the grid's rays met in that column. It is a separate switch, off by default, and it needs the height grid. The name rules are the crosshair's: the display name, matching `^[A-Za-z][A-Za-z '-]{0,47}$`, never sent otherwise. A block the game does not draw (barrier, structure void) is never named. Fluids are named `Water` and `Lava`, as the crosshair names them. Labels such as "danger" stay forbidden. A name comes only from what the screen draws.

Design decisions:

- **One name per cell: the highest point where any ray ended in that column, on a block face not seen from below, or on a fluid surface.** A face seen from below (a roof, a ceiling, the underside of leaves) never names a column, as it gives no height. The height describes the top of the ground, and the highest drawn thing met is what a player sees on top of that column. It is deterministic and does not depend on how many rays a near column gets, which a majority vote would. Plants met above the ground name the plant; that is what is drawn.
- **An entity never gives a name.** The grid's entity boxes are conservative masks, inflated by 0.5 blocks, not drawn surfaces, and entities have their own read. A cell whose rays met only an entity, or nothing, has no name and keeps its height text.
- **A name that fails the pattern, or an undrawn block, is left out of that cell.** The grid is still sent. The next highest named end in the column gives the name.
- **Heights do not change.** Names are computed from the same rays in the same read. The bridge adds a `names` key only when asked with `names=1`; without it the answer is byte for byte what it was.
- **The text is plain.** A cell reads as its height, then its name, such as `? Lava`, with `|` between cells. A short legend sentence says so. About 100 more tokens beside a picture is cheap, and a misread legend would spoil the measurement.

## Consequences

The effect of names on play is measured, as for the height grid: the switch is per run and the run manifest records it. If the user does not approve, remove the switch; nothing else depends on it. If the user approves, ADR-0030's bullet should be reworded in a human-approved amendment.

## Evidence

`mod/README.md` ("Height grid", "Crosshair"), `mod/src/main/kotlin/dev/lamo/ColumnNames.kt`, `agent-ts/src/height-grid.ts`, ADR-0030.
