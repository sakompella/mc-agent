import { Result } from "better-result";
import type { HelperRead } from "../../mcsdk/src/public.ts";

export const HELPER_READS = ["entities", "crosshair", "heightGrid"] as const satisfies readonly HelperRead[];

export const parseReads = (text: string | undefined): Result<HelperRead[], Error> => {
	if (text === undefined) return Result.ok([]);
	const names = text.split(",");
	const reads = names.map((name) => HELPER_READS.find((read) => read === name));

	if (reads.some((read) => read === undefined)) return Result.err(new Error(`--reads takes comma-separated names from ${HELPER_READS.join(", ")}`));

	return Result.ok([...new Set(reads.filter((read) => read !== undefined))]);
};

export const helperReadOptions = (reads: readonly HelperRead[]) => ({
	heightGrid: reads.includes("heightGrid"),
	gridNames: true,
	crosshair: reads.includes("crosshair"),
	entities: reads.includes("entities"),
});
