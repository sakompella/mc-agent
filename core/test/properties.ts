import type { Json } from "../src/json.ts";
import { parsePython, pythonDumps } from "../src/python-json.ts";
import { contentLines } from "../src/lines.ts";
import { fixed, fmean, fsum, general, median, pythonFloat, round, sum } from "../src/python-numbers.ts";
import { byCodePoint, pythonLength, pythonRepr, pythonSlice, pythonStr, pythonStrip, splitLines } from "../src/python-text.ts";

/** Each property names the Python expression over `case` whose `json.dumps` its vectors keep, and what core answers for the same case. */
export interface Property {
	readonly name: string;
	readonly python: string;
	readonly ours: (input: Json) => Json;
}

export const PROPERTIES: ReadonlyArray<Property> = [
	{
		name: "dumps",
		python: '[json.dumps(case), json.dumps(case, sort_keys=True), json.dumps(case, sort_keys=True, separators=(",", ":")), json.dumps(case, indent=2)]',
		ours: (value) => [pythonDumps(value), pythonDumps(value, { sortKeys: true }), pythonDumps(value, { sortKeys: true, compact: true }), pythonDumps(value, { indent: 2 })],
	},
	{
		name: "dumps-floats",
		python: "[json.dumps(case), json.dumps(case, sort_keys=True)]",
		ours: (value) => [pythonDumps(value, { numbers: "floats" }), pythonDumps(value, { numbers: "floats", sortKeys: true })],
	},
	{
		name: "loads",
		python: "[json.dumps(json.loads(case)), json.dumps(json.loads(case), indent=2)]",
		ours: (value) => [pythonDumps(parsePython(String(value))), pythonDumps(parsePython(String(value)), { indent: 2 })],
	},
	{
		name: "repr",
		python: "[repr(case), str(case)]",
		ours: (value) => [pythonRepr(value), pythonStr(value)],
	},
	{
		name: "order",
		python: "(case[0] > case[1]) - (case[0] < case[1])",
		ours: (pair) => {
			const [left = "", right = ""] = Array.isArray(pair) ? pair.map(String) : [];

			return Math.sign(byCodePoint(left, right));
		},
	},
	{
		name: "lines",
		python: "[case.splitlines(), case.splitlines(keepends=True), case.strip(), len(case), case[1:-1]]",
		ours: (value) => {
			const line = String(value);

			return [splitLines(line), splitLines(line, { keepEnds: true }), pythonStrip(line), pythonLength(line), pythonSlice(line, 1, -1)];
		},
	},
	{
		name: "content-lines",
		python: '[line for line in case.split("\\n") if line.strip()]',
		ours: (value) => [...contentLines(String(value))],
	},
	{
		name: "numbers",
		python:
			'[f"{case[0]:.0f}", f"{case[0]:.1f}", f"{case[0]:.3f}", f"{case[0]:g}", repr(case[0]), repr(round(case[0], 0)), repr(round(case[0], 2)), repr(round(case[0], 3)), repr(sum(case)), repr(math.fsum(case)), repr(statistics.fmean(case)), repr(statistics.median(case))]',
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
