import type { Example, TurnNote } from "./examples.ts";

/** Tinker's training price for Inkling 2 Mini at a 64K window, in dollars per million tokens. */
export const TRAINING_USD_PER_MTOK = 0.75;

const quantile = (sorted: readonly number[], q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;

/** The token distribution of `examples`. */
export const tokenStats = (examples: readonly Example[]) => {
	const tokens = examples.map((example) => example.meta.tokens).toSorted((a, b) => a - b);
	const total = tokens.reduce((sum, count) => sum + count, 0);

	return {
		examples: examples.length,
		tokens: total,
		trained: examples.reduce((sum, example) => sum + example.meta.trained, 0),
		perExample: {
			mean: Math.round(total / Math.max(1, tokens.length)),
			p10: quantile(tokens, 0.1),
			p50: quantile(tokens, 0.5),
			p90: quantile(tokens, 0.9),
			p95: quantile(tokens, 0.95),
			max: tokens.at(-1) ?? 0,
		},
		costUsd: { epoch1: (total / 1e6) * TRAINING_USD_PER_MTOK, epoch2: ((2 * total) / 1e6) * TRAINING_USD_PER_MTOK },
	};
};

/** What became of the target turns: counts by fate, the share of kept turns that answer an error, and the flagged rate (flagged of kept and flagged). */
export const turnStats = (notes: readonly TurnNote[]) => {
	const count = (fate: TurnNote["fate"]): number => notes.filter((note) => note.fate === fate).length;
	const kept = count("kept");
	const flagged = count("flagged");
	const named = notes.filter((note) => note.missing.length > 0).length;

	return {
		turns: notes.length,
		kept,
		flagged,
		tail: count("tail"),
		unfit: count("unfit"),
		unchecked: count("unchecked"),
		recoveryShare: kept === 0 ? 0 : notes.filter((note) => note.fate === "kept" && note.recovery).length / kept,
		flaggedRate: named / Math.max(1, notes.filter((note) => note.fate === "kept" || note.fate === "flagged").length),
	};
};
