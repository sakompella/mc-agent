import type { HelperRead } from "../../mcsdk/src/public.ts";

export const HELPER_READS = ["entities", "crosshair", "heightGrid"] as const satisfies readonly HelperRead[];

/** What a run has on when its spec leaves `reads` out: every helper read (ADR-0042, the user, 2026-10-29). A spec says `reads: []` for none. */
export const DEFAULT_READS: readonly HelperRead[] = HELPER_READS;

export const helperReadsFact = (reads: readonly HelperRead[]): string =>
	`Helper reads on in this run: ${reads.length === 0 ? "none" : reads.join(", ")}. They are set when the run starts; nothing inside the run can change them.`;

export const helperReadOptions = (reads: readonly HelperRead[]) => ({
	heightGrid: reads.includes("heightGrid"),
	gridNames: true,
	crosshair: reads.includes("crosshair"),
	entities: reads.includes("entities"),
});
