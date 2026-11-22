import type { HelperRead } from "../../mcsdk/src/public.ts";
import { type Ahead, DEFAULT_AHEAD } from "./bridge/height-grid.ts";

export const HELPER_READS = ["entities", "crosshair", "heightGrid", "visibleSurfaces", "itemNames", "screenCues", "subtitles", "coordinates", "around"] as const satisfies readonly HelperRead[];

/**
 * What a run has on when its spec leaves `reads` out: every approved helper read (ADR-0042, the user, 2026-10-29; `visibleSurfaces` too, the user, 2026-11-22, #240). `itemNames` (#241), `screenCues` (#243) and `subtitles` (#242) wait for their
 * own ADR-0030 review, so a spec names them to turn them on. A spec says `reads: []` for none.
 */
export const DEFAULT_READS: readonly HelperRead[] = ["entities", "crosshair", "heightGrid", "visibleSurfaces"];

/** What a run may see beyond its screen: `screen` is what a player's screen shows, `around` adds the `around` read (ADR-0052). `around` is the default (the user, 2026-11-22). */
export type SightSetting = "screen" | "around";

export const SIGHTS = ["screen", "around"] as const satisfies readonly SightSetting[];

export const DEFAULT_SIGHT: SightSetting = "around";

/** `reads` with what `sight` adds to them: the `around` read for `around`, once. */
export const sightReads = (reads: readonly HelperRead[], sight: SightSetting): readonly HelperRead[] => (sight === "around" && !reads.includes("around") ? [...reads, "around"] : reads);

/**
 * How far the run's height grid reaches: the cells ahead in each row (5 to 10, from the same rays, which stop at 12 blocks) and whether each row starts with the
 * rank of the player's own column (`mod/README.md`, "How far ahead" and "Own column"). A run spec's `agent.height_grid` chooses it; the default is 5 ahead without
 * the own column until its ADR-0030 review (#244).
 */
export type GridReach = { ahead: Ahead; ownColumn: boolean };

export const DEFAULT_GRID_REACH: GridReach = { ahead: DEFAULT_AHEAD, ownColumn: false };

/** The run's helper reads, as the harness doc says them. They are set when the run starts. */
export const helperReadsFact = (reads: readonly HelperRead[]): string =>
	reads.length === 0 ? "No SDK helper reads are available in this run." : `These SDK reads are available in this run: ${reads.toSorted().join(", ")}. They stay the same for the whole run.`;

export const helperReadOptions = (reads: readonly HelperRead[], reach: GridReach = DEFAULT_GRID_REACH) => ({
	heightGrid: reads.includes("heightGrid"),
	gridNames: true,
	gridAhead: reach.ahead,
	gridFrom: reach.ownColumn ? (0 as const) : (1 as const),
	crosshair: reads.includes("crosshair"),
	entities: reads.includes("entities"),
	visibleSurfaces: reads.includes("visibleSurfaces"),
	itemNames: reads.includes("itemNames"),
	screenCues: reads.includes("screenCues"),
	subtitles: reads.includes("subtitles"),
	coordinates: reads.includes("coordinates"),
	around: reads.includes("around"),
});
