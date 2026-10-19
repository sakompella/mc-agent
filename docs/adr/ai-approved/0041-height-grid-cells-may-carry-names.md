# 0041. Height-grid cells may carry names

- Status: proposed (needs the user's approval; it amends one clause of ADR-0030)
- Date: 2026-10-19
- Approved by: nobody yet. Written by an agent at the user's request for the idea.

## Context

The height grid gives each cell a ground height, built from what the screen shows. A fluid surface stops a ray but gives no height, so a lava or water cell reads only `?` and the model cannot tell it from an unseen cell. A player sees the lava, and sees where its surface is as plainly as the top of a block. The grid describes what is drawn. The crosshair already names one point of the screen, in English, by the block's display name. The user proposed naming each grid cell the same way.

## Decision

This amends two things in ADR-0030's height-grid bullet, only on runs with names on: its last sentence, "It carries heights only, never block names or labels such as 'danger'", and the rule that things drawn but walked through, a fluid among them, stop rays but give no height. Everything else in that bullet stands.

On runs that switch it on, each cell may carry the English display name of the block or fluid the grid's rays met in that column. It is a separate switch, off by default, and it needs the height grid. The name rules are the crosshair's: the display name, matching `^[A-Za-z][A-Za-z '-]{0,47}$`, never sent otherwise. A block the game does not draw (barrier, structure void) is never named. Fluids are named `Water` and `Lava`, as the crosshair names them. Labels such as "danger" stay forbidden. A name comes only from what the screen draws.

Design decisions:

- **One name per cell: the highest point where any ray ended in that column, on a block face not seen from below, or on a fluid surface.** A face seen from below (a roof, a ceiling, the underside of leaves) never names a column, as it gives no height. The height describes the top of the ground, and the highest drawn thing met is what a player sees on top of that column. It is deterministic and does not depend on how many rays a near column gets, which a majority vote would. Plants met above the ground name the plant; that is what is drawn.
- **An entity never gives a name.** The grid's entity boxes are conservative masks, inflated by 0.5 blocks, not drawn surfaces, and entities have their own read. A cell whose rays met only an entity, or nothing, has no name and keeps its height text.
- **A name that fails the pattern, or an undrawn block, is left out of that cell.** The grid is still sent. The next highest named end in the column gives the name.
- **With names on, a fluid surface the rays meet gives a height.** It is the surface's drawn height, in the same half blocks and rounding as a block top: a ray meeting the fluid's top gives it exactly, one entering its side gives a lower bound, one meeting its underside nothing, as for blocks. A lava pool at floor level reads `0 Lava`, not `? Lava`. The fluid's surface is as visible as a block top, so this is what the screen shows. A ray that starts inside a fluid is as before. Empty-space upper bounds are off for such a column, since a fluid can be a thinner layer than the half block that air can rule out.
- **With names off, nothing changes.** The same rays are cast once; heights are accumulated twice, with fluid surfaces counted and without. The bridge sends the heights with fluids, and `names`, only when asked with `names=1`; without it the answer is byte for byte what it was, and fluids give no height, so earlier height-grid measurements stay comparable. Names never change the heights of blocks.
- **The text is plain.** A cell reads as its height, then its name, such as `-0.5 Lava`, with `|` between cells. A short legend sentence says so, and that a fluid's height is its surface. About 100 more tokens beside a picture is cheap, and a misread legend would spoil the measurement.

## Consequences

The effect of names on play is measured, as for the height grid: the switch is per run and the run manifest records it. If the user does not approve, remove the switch; nothing else depends on it, and the heights of names-off runs are unchanged. If the user approves, ADR-0030's bullet should be reworded in a human-approved amendment.

## Evidence

`mod/README.md` ("Height grid", "Crosshair"), `mod/src/main/kotlin/dev/lamo/ColumnNames.kt`, `agent-ts/src/height-grid.ts`, ADR-0030.
