import type { HelperRead } from "../../mcsdk/src/public.ts";

export const HELPER_READS = ["entities", "crosshair", "heightGrid", "visibleSurfaces"] as const satisfies readonly HelperRead[];

/**
 * What a run has on when its spec leaves `reads` out: every approved helper read (ADR-0042, the user, 2026-10-29). `visibleSurfaces` waits for its own
 * ADR-0030 review (#240), so a spec names it to turn it on. A spec says `reads: []` for none.
 */
export const DEFAULT_READS: readonly HelperRead[] = ["entities", "crosshair", "heightGrid"];

/** The run's helper reads, as the harness doc says them. They are set when the run starts. */
export const helperReadsFact = (reads: readonly HelperRead[]): string =>
	reads.length === 0 ? "No SDK helper reads are available in this run." : `These SDK reads are available in this run: ${reads.toSorted().join(", ")}. They stay the same for the whole run.`;

export const helperReadOptions = (reads: readonly HelperRead[]) => ({
	heightGrid: reads.includes("heightGrid"),
	gridNames: true,
	crosshair: reads.includes("crosshair"),
	entities: reads.includes("entities"),
	visibleSurfaces: reads.includes("visibleSurfaces"),
});
