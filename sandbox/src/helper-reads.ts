import type { HelperRead } from "../../mcsdk/src/public.ts";

export const HELPER_READS = ["entities", "crosshair", "heightGrid"] as const satisfies readonly HelperRead[];

export const helperReadOptions = (reads: readonly HelperRead[]) => ({
	heightGrid: reads.includes("heightGrid"),
	gridNames: true,
	crosshair: reads.includes("crosshair"),
	entities: reads.includes("entities"),
});
