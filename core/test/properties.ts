import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type Json, matchJson, PythonFloat, type PythonJson } from "../src/json.ts";
import { parsePython, pythonDumps } from "../src/python-json.ts";
import { contentLines } from "../src/lines.ts";
import { fixed, fmean, fsum, general, median, pythonFloat, round, sum } from "../src/python-numbers.ts";
import { byCodePoint, pythonLength, pythonRepr, pythonSlice, pythonStr, pythonStrip, splitLines } from "../src/python-text.ts";

/**
 * Each property names a Python expression over `case` and what core answers for the same case. Python reads each case as the JSON text `JSON.stringify` writes,
 * ints as floats with `parseInt: "float"`, and answers with `json.dumps` of the expression. A case is plain JSON, as the vectors keep it.
 */
export interface Property {
	readonly name: string;
	readonly python: string;
	readonly parseInt?: "float";
	readonly draw: gs.Generator<Json>;
	readonly ours: (input: Json) => Json;
}

/**
 * A double whose `JSON.stringify` text Python reads as the same float: finite, no -0, and no integer between 2^53 and 1e21, which `JSON.stringify` writes
 * in digits and Python reads as an int.
 */
const double = (generator: gs.Generator<number>): gs.Generator<number> =>
	generator.map((x) => {
		if (!Number.isFinite(x)) return 0;

		return Number.isInteger(x) && !Number.isSafeInteger(x) && Math.abs(x) < 1e21 ? x * 1e6 : x + 0;
	});

const numbers = gs.oneOf(
	gs.integers({ minValue: Number.MIN_SAFE_INTEGER, maxValue: Number.MAX_SAFE_INTEGER }),
	gs.integers({ minValue: -1000, maxValue: 1000 }),
	double(gs.floats({ allowNan: false, allowInfinity: false })),
	double(gs.tuples(gs.floats({ minValue: -10, maxValue: 10 }), gs.integers({ minValue: -320, maxValue: 300 })).map(([x, power]) => x * 10 ** power)),
);

const characters = ["a", "z", "\x00", "\x1f", "\x7f", "\u0080", "\u00e9", "\ud7ff", "\ue000", "\uffff", "\u{10000}", "\u{1f600}", '"', "'", "\\", "\n", "\r", "\t", " "];

const text = (maxSize: number) =>
	gs.oneOf(
		gs.arrays(gs.sampledFrom(characters), { maxSize }).map((parts) => parts.join("")),
		gs.text({ maxSize }),
	);

const jsonOf = (leaf: gs.Generator<Json>): gs.Generator<Json> => {
	const nested = (inner: gs.Generator<Json>): gs.Generator<Json> =>
		gs.oneOf<Json>(
			inner,
			gs.arrays(inner, { maxSize: 4 }),
			gs.arrays(gs.tuples(text(4), inner), { maxSize: 4 }).map((pairs) => Object.fromEntries(pairs)),
		);

	return nested(nested(nested(leaf)));
};

const json = jsonOf(gs.oneOf<Json>(gs.just(null), gs.booleans(), numbers, text(8)));

/** Python's values as `json.dumps` writes them, ints (some past 2^53) apart from floats, which `parsePython` must keep apart. */
const pythonText = (() => {
	const leaf = gs.oneOf<PythonJson>(
		gs.just(null),
		gs.booleans(),
		numbers,
		text(8),
		gs.integers({ minValue: 0, maxValue: 2 ** 40 }).map((x) => 2n ** 60n * BigInt(x) + 7n),
		numbers.map((x) => new PythonFloat(x)),
	);

	const nested = (inner: gs.Generator<PythonJson>): gs.Generator<PythonJson> =>
		gs.oneOf<PythonJson>(
			inner,
			gs.arrays(inner, { maxSize: 4 }),
			gs.arrays(gs.tuples(text(4), inner), { maxSize: 4 }).map((pairs) => Object.fromEntries(pairs)),
		);

	return nested(nested(nested(leaf))).map((value) => pythonDumps(value));
})();

const lines = gs
	.arrays(gs.oneOf(gs.sampledFrom(["a", "\u00e9", "\u{1f600}", "\n", "\r", "\r\n", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x1f", "\x85", "\u00a0", "\u2028", "\u2029", "\ufeff", "\t", " "]), text(3)), {
		maxSize: 10,
	})
	.map((parts) => parts.join(""));

export const PROPERTIES: ReadonlyArray<Property> = [
	{
		name: "dumps",
		python: '[json.dumps(case), json.dumps(case, sort_keys=True), json.dumps(case, sort_keys=True, separators=(",", ":")), json.dumps(case, indent=2)]',
		draw: json,
		ours: (value) => [pythonDumps(value), pythonDumps(value, { sortKeys: true }), pythonDumps(value, { sortKeys: true, compact: true }), pythonDumps(value, { indent: 2 })],
	},
	{
		name: "dumps-floats",
		python: "[json.dumps(case), json.dumps(case, sort_keys=True)]",
		parseInt: "float",
		draw: json,
		ours: (value) => [pythonDumps(value, { numbers: "floats" }), pythonDumps(value, { numbers: "floats", sortKeys: true })],
	},
	{
		name: "loads",
		python: "[json.dumps(json.loads(case)), json.dumps(json.loads(case), indent=2)]",
		draw: pythonText,
		ours: (value) => [pythonDumps(parsePython(String(value))), pythonDumps(parsePython(String(value)), { indent: 2 })],
	},
	{
		name: "repr",
		python: "[repr(case), str(case)]",
		draw: json,
		ours: (value) => [pythonRepr(value), pythonStr(value)],
	},
	{
		name: "order",
		python: "(case[0] > case[1]) - (case[0] < case[1])",
		draw: gs.tuples(text(6), text(6)),
		ours: (pair) => {
			const [left = "", right = ""] = Array.isArray(pair) ? pair.map(String) : [];

			return Math.sign(byCodePoint(left, right));
		},
	},
	{
		name: "lines",
		python: "[case.splitlines(), case.splitlines(keepends=True), case.strip(), len(case), case[1:-1]]",
		draw: lines,
		ours: (value) => {
			const line = String(value);

			return [splitLines(line), splitLines(line, { keepEnds: true }), pythonStrip(line), pythonLength(line), pythonSlice(line, 1, -1)];
		},
	},
	{
		name: "content-lines",
		python: '[line for line in case.split("\\n") if line.strip()]',
		draw: lines,
		ours: (value) => [...contentLines(String(value))],
	},
	{
		name: "numbers",
		python:
			'[f"{case[0]:.0f}", f"{case[0]:.1f}", f"{case[0]:.3f}", f"{case[0]:g}", repr(case[0]), repr(round(case[0], 0)), repr(round(case[0], 2)), repr(round(case[0], 3)), repr(sum(case)), repr(math.fsum(case)), repr(statistics.fmean(case)), repr(statistics.median(case))]',
		parseInt: "float",
		draw: gs.arrays(
			gs.oneOf(
				gs.tuples(gs.integers({ minValue: -100000, maxValue: 100000 }), gs.integers({ minValue: 0, maxValue: 12 })).map(([x, power]) => x / 2 ** power),
				double(gs.floats({ minValue: -2000, maxValue: 2000 })),
				double(gs.tuples(gs.floats({ minValue: -10, maxValue: 10 }), gs.integers({ minValue: -8, maxValue: 12 })).map(([x, power]) => x * 10 ** power)),
				double(gs.floats({ minValue: -1e15, maxValue: 1e15 })),
			),
			{ minSize: 1, maxSize: 6 },
		),
		ours: (values) => {
			const xs = Array.isArray(values) ? values.map(Number) : [];
			const [x = 0] = xs;

			return [
				fixed(x, 0),
				fixed(x, 1),
				fixed(x, 3),
				general(x),
				pythonFloat(x),
				pythonFloat(round(x, 0)),
				pythonFloat(round(x, 2)),
				pythonFloat(round(x, 3)),
				pythonFloat(sum(xs)),
				pythonFloat(fsum(xs)),
				pythonFloat(fmean(xs)),
				pythonFloat(median(xs)),
			];
		},
	},
];

export const drawCases = (property: Property, testCases: number): Json[] => {
	const cases: Json[] = [];
	hegel.test(
		(tc) => {
			cases.push(tc.draw(property.draw));
		},
		{ testCases },
	);

	return cases;
};

const textOf = (value: PythonJson): string =>
	matchJson(value, {
		null: () => "",
		boolean: () => "",
		number: () => "",
		bigint: () => "",
		float: () => "",
		string: (text) => text,
		list: (items) => items.map(textOf).join(""),
		fields: (fields) =>
			Object.entries(fields)
				.map(([key, each]) => key + textOf(each))
				.join(""),
	});

/**
 * `cases` without those holding a character this Bun's Unicode assigns and the compared Python's does not: Bun can be on a newer Unicode version than
 * Python, and Python escapes in `repr` and refuses as printable what it does not know. Every case is kept without python3.
 */
export const knownToPython = (cases: ReadonlyArray<Json>): Json[] => {
	const characters = [...new Set(cases.flatMap((each) => Array.from(textOf(each))))];

	const run =
		Bun.which("python3") === null
			? undefined
			: Bun.spawnSync(["python3", "-c", "import json, sys, unicodedata\nprint(json.dumps([c for c in json.load(sys.stdin) if unicodedata.category(c) == 'Cn']))"], {
					stdin: new TextEncoder().encode(JSON.stringify(characters)),
					env: { ...process.env, PYTHONUTF8: "1" },
				});

	if (run === undefined) return [...cases];

	if (run.exitCode !== 0) throw new Error(`python3 failed to name its unassigned characters: ${run.stderr.toString()}`);
	// SAFETY: the program above prints a JSON list of the characters it was given.
	const unknown = new Set((JSON.parse(run.stdout.toString()) as string[]).filter((character) => !/\p{Cn}/u.test(character)));

	return cases.filter((each) => !Array.from(textOf(each)).some((character) => unknown.has(character)));
};

/** Python's answers to `cases`, one per case, or undefined without python3. */
export const askPython = (property: Property, cases: ReadonlyArray<Json>): Json[] | undefined => {
	if (Bun.which("python3") === null) return undefined;
	const parse = property.parseInt === "float" ? ", parse_int=float" : "";
	const program = `import json, math, statistics, sys\nfor line in sys.stdin:\n    case = json.loads(line${parse})\n    print(json.dumps(${property.python}))`;
	const run = Bun.spawnSync(["python3", "-c", program], { stdin: new TextEncoder().encode(cases.map((one) => `${JSON.stringify(one)}\n`).join("")), env: { ...process.env, PYTHONUTF8: "1" } });

	if (run.exitCode !== 0) throw new Error(`python3 failed on ${property.name}: ${run.stderr.toString()}`);

	return run.stdout
		.toString()
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
};
