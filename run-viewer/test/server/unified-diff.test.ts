import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { splitLines } from "@lamo/core/python-text";
import { unifiedDiff } from "../../src/server/unified-diff.ts";

/** Pairs of texts and Python's `difflib.unified_diff` of them, frozen before Python left the repo. */
const vectors = (name: string): ReadonlyArray<{ readonly case: readonly [string, string]; readonly python: string }> =>
	readFileSync(`${import.meta.dir}/vectors/${name}.jsonl`, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

const lines = (text: string): ReadonlyArray<string> => splitLines(text, { keepEnds: true });

test("unified diffs read as Python's", () => {
	const cases = vectors("unified-diff");

	expect(cases.map(({ case: [before, after] }) => unifiedDiff(lines(before), lines(after), "f before", "f after", 2))).toEqual(cases.map((each) => each.python));
});

test("a long file with popular lines diffs as Python's, autojunk included", () => {
	const cases = vectors("unified-diff-long");

	expect(cases.map(({ case: [before, after] }) => unifiedDiff(lines(before), lines(after), "a", "b", 2))).toEqual(cases.map((each) => each.python));
});
