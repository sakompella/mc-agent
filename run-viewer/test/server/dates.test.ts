import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { FilterInvalid, isoDate } from "../../src/server/tracks.ts";

const ours = (text: string): string => {
	try {
		return isoDate(text);
	} catch (error) {
		return error instanceof FilterInvalid ? `error: ${error.message}` : `threw: ${String(error)}`;
	}
};

/** Dates in every form `date.fromisoformat` reads, near and past the edges of each field, and what Python 3.14 answered, frozen before Python left the repo. */
const VECTORS: ReadonlyArray<{ readonly case: string; readonly python: string }> = readFileSync(`${import.meta.dir}/vectors/dates.jsonl`, "utf8")
	.trim()
	.split("\n")
	.map((line) => JSON.parse(line));

test("a date reads as Python 3.14's date.fromisoformat reads it, or is refused with its message", () => {
	expect(VECTORS.map((vector) => ours(vector.case))).toEqual(VECTORS.map((vector) => vector.python));
});
