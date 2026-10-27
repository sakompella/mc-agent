import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { splitLines } from "@lamo/core/python-text";
import { unifiedDiff } from "../../src/server/unified-diff.ts";

/** What Python itself answers, while `server.py` is the reference: each case is one JSON line in, one JSON line out. */
const python = (program: string, cases: ReadonlyArray<unknown>): ReadonlyArray<unknown> => {
	const run = Bun.spawnSync(["python3", "-c", `import json, sys, difflib\nfor line in sys.stdin:\n    case = json.loads(line)\n    print(json.dumps(${program}))`], {
		stdin: new TextEncoder().encode(cases.map((one) => `${JSON.stringify(one)}\n`).join("")),
	});

	return new TextDecoder()
		.decode(run.stdout)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
};

const hasPython = Bun.which("python3") !== null;

const line = gs.oneOf(gs.sampledFrom(["a", "b", "c", "a\n", "b\n", "\n", "x\r\n", "y\r", "\x0c", " \t", "\u2028z", "\u00a0"]), gs.text({ maxSize: 4 }));

const lines = (text: string): ReadonlyArray<string> => splitLines(text, { keepEnds: true });

test.skipIf(!hasPython)("unified diffs read as Python's", () => {
	const cases: Array<readonly [string, string]> = [];
	hegel.test((tc) => {
		cases.push([tc.draw(gs.arrays(line, { maxSize: 12 })).join(""), tc.draw(gs.arrays(line, { maxSize: 12 })).join("")]);
	});
	const ours = cases.map(([before, after]) => unifiedDiff(lines(before), lines(after), "f before", "f after", 2));
	expect(python('"".join(difflib.unified_diff(case[0].splitlines(keepends=True), case[1].splitlines(keepends=True), "f before", "f after", n=2))', cases)).toEqual(ours);
});

test.skipIf(!hasPython)("a long file with popular lines diffs as Python's, autojunk included", () => {
	const cases: Array<readonly [string, string]> = [];
	hegel.test(
		(tc) => {
			const lines = tc.draw(gs.arrays(gs.sampledFrom(["}\n", "  x\n", "  y\n", "\n", "z\n", "w\n"]), { minSize: 200, maxSize: 260 }));
			const changed = tc.draw(gs.arrays(gs.tuples(gs.integers({ minValue: 0, maxValue: 199 }), gs.sampledFrom(["new\n", "}\n", ""])), { maxSize: 6 }));
			const after = [...lines];

			for (const [at, text] of changed) after.splice(at, text === "" ? 1 : 0, ...(text === "" ? [] : [text]));
			cases.push([lines.join(""), after.join("")]);
		},
		{ testCases: 30 },
	);
	expect(python('"".join(difflib.unified_diff(case[0].splitlines(keepends=True), case[1].splitlines(keepends=True), "a", "b", n=2))', cases)).toEqual(
		cases.map(([before, after]) => unifiedDiff(lines(before), lines(after), "a", "b", 2)),
	);
});
