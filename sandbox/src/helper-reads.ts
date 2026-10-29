import type { HelperRead } from "../../mcsdk/src/public.ts";

export const HELPER_READS = ["entities", "crosshair", "heightGrid"] as const satisfies readonly HelperRead[];

export const helperReadsFact = (reads: readonly HelperRead[]): string =>
	`Helper reads on in this run: ${reads.length === 0 ? "none" : reads.join(", ")}. They are set when the run starts; nothing inside the run can change them.`;

export const helperReadOptions = (reads: readonly HelperRead[]) => ({
	heightGrid: reads.includes("heightGrid"),
	gridNames: true,
	crosshair: reads.includes("crosshair"),
	entities: reads.includes("entities"),
});
