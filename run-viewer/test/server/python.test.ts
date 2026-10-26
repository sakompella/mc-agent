import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type Json, pythonDumps, pythonRound, pythonStrip, splitLines } from "../../src/server/python.ts";
import { unifiedDiff } from "../../src/server/unified-diff.ts";

/** What Python itself answers, while `server.py` is the reference: each case is one JSON line in, one JSON line out. */
const python = (program: string, cases: ReadonlyArray<unknown>): ReadonlyArray<unknown> => {
	const run = Bun.spawnSync(["python3", "-c", `import json, sys, difflib\nfor line in sys.stdin:\n    case = json.loads(line)\n    print(json.dumps(${program}))`], { stdin: new TextEncoder().encode(cases.map((one) => `${JSON.stringify(one)}\n`).join("")) });

	return new TextDecoder().decode(run.stdout).trim().split("\n").map((line) => JSON.parse(line));
};

const hasPython = Bun.which("python3") !== null;

test("a tie rounds to the even digit, as Python rounds it", () => {
	expect([pythonRound(0.125, 2), pythonRound(0.375, 2), pythonRound(2.675, 2), pythonRound(-0.125, 2), pythonRound(2.5), pythonRound(3.5), pythonRound(-2.5)]).toEqual([0.12, 0.38, 2.67, -0.12, 2, 4, -2]);
});

test.skipIf(!hasPython)("rounding agrees with Python's round on any double", () => {
	const cases: Array<readonly [number, number]> = [];
	hegel.test((tc) => {
		cases.push([tc.draw(gs.floats({ minValue: -1e6, maxValue: 1e6, allowNan: false, allowInfinity: false })), tc.draw(gs.integers({ minValue: 0, maxValue: 3 }))]);
	});
	expect(python("round(case[0], case[1])", cases)).toEqual(cases.map(([x, digits]) => pythonRound(x, digits)));
});

const nested = (inner: gs.Generator<Json>): gs.Generator<Json> => gs.oneOf<Json>(inner, gs.arrays(inner, { maxSize: 3 }), gs.arrays(gs.tuples(gs.text({ maxSize: 3 }), inner), { maxSize: 3 }).map((pairs) => Object.fromEntries(pairs)));

const json = nested(nested(gs.oneOf<Json>(gs.just(null), gs.booleans(), gs.integers({ minValue: -1000, maxValue: 1000 }), gs.text({ maxSize: 6 }))));

test.skipIf(!hasPython)("JSON text is Python's json.dumps text, sorted and compact or not", () => {
	const cases: Array<Json> = [];
	hegel.test((tc) => {
		cases.push(tc.draw(json));
	});
	expect(python('[json.dumps(case), json.dumps(case, sort_keys=True), json.dumps(case, sort_keys=True, separators=(",", ":"))]', cases)).toEqual(
		cases.map((one) => [pythonDumps(one), pythonDumps(one, { sortKeys: true }), pythonDumps(one, { sortKeys: true, compact: true })]),
	);
});

const line = gs.oneOf(gs.sampledFrom(["a", "b", "c", "a\n", "b\n", "\n", "x\r\n", "y\r", "\x0c", " \t", "\u2028z", "\u00a0"]), gs.text({ maxSize: 4 }));

test.skipIf(!hasPython)("lines split, ends strip and unified diffs read as Python's", () => {
	const cases: Array<readonly [string, string]> = [];
	hegel.test((tc) => {
		cases.push([tc.draw(gs.arrays(line, { maxSize: 12 })).join(""), tc.draw(gs.arrays(line, { maxSize: 12 })).join("")]);
	});
	const ours = cases.map(([before, after]) => [splitLines(before), pythonStrip(before), unifiedDiff(splitLines(before), splitLines(after), "f before", "f after", 2)]);
	expect(python('[case[0].splitlines(keepends=True), case[0].strip(), "".join(difflib.unified_diff(case[0].splitlines(keepends=True), case[1].splitlines(keepends=True), "f before", "f after", n=2))]', cases)).toEqual(ours);
});

test.skipIf(!hasPython)("a long file with popular lines diffs as Python's, autojunk included", () => {
	const cases: Array<readonly [string, string]> = [];
	hegel.test((tc) => {
		const lines = tc.draw(gs.arrays(gs.sampledFrom(["}\n", "  x\n", "  y\n", "\n", "z\n", "w\n"]), { minSize: 200, maxSize: 260 }));
		const changed = tc.draw(gs.arrays(gs.tuples(gs.integers({ minValue: 0, maxValue: 199 }), gs.sampledFrom(["new\n", "}\n", ""])), { maxSize: 6 }));
		const after = [...lines];

		for (const [at, text] of changed) after.splice(at, text === "" ? 1 : 0, ...(text === "" ? [] : [text]));
		cases.push([lines.join(""), after.join("")]);
	}, { testCases: 30 });
	expect(python('"".join(difflib.unified_diff(case[0].splitlines(keepends=True), case[1].splitlines(keepends=True), "a", "b", n=2))', cases)).toEqual(cases.map(([before, after]) => unifiedDiff(splitLines(before), splitLines(after), "a", "b", 2)));
});
