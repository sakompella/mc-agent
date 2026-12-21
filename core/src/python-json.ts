import { matchJson, PythonFloat, type PythonJson, type RecordJson } from "./json.ts";
import { pythonFloat, pythonNumber } from "./python-numbers.ts";
import { byCodePoint } from "./python-text.ts";

const INTEGER = /^-?\d+$/;

interface Source {
	readonly source?: string;
}

/** `JSON.parse`, keeping an integer past 2^53 exact as a bigint, as Python reads it. */
export const parseJson = (text: string): RecordJson =>
	JSON.parse(text, (_key, value: RecordJson, context?: Source) => (context?.source !== undefined && INTEGER.test(context.source) && !Number.isSafeInteger(value) ? BigInt(context.source) : value));

/** Python's `json.loads`: an integer stays an int (a bigint past 2^53, and `-0` is 0), any other number is a `PythonFloat`. */
export const parsePython = (text: string): PythonJson =>
	JSON.parse(text, (_key, value: PythonJson, context?: Source) => {
		if (context?.source === undefined || !Number.isFinite(value)) return value;

		if (!INTEGER.test(context.source)) return new PythonFloat(Number(value));

		if (value === 0) return 0;

		return Number.isSafeInteger(value) ? value : BigInt(context.source);
	});

const ESCAPES: ReadonlyMap<string, string> = new Map([
	['"', '\\"'],
	["\\", "\\\\"],
	["\n", "\\n"],
	["\r", "\\r"],
	["\t", "\\t"],
	["\b", "\\b"],
	["\f", "\\f"],
]);

/** A string as `json.dumps` writes it with `ensure_ascii`: anything outside printable ASCII escaped, by UTF-16 unit. */
const pythonString = (text: string): string => `"${text.replace(/[\\"]|[^ -~]/g, (unit) => ESCAPES.get(unit) ?? `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;

export interface DumpOptions {
	/**
	 * How a JavaScript number or bigint reads. `as-parsed` (the default) writes a bigint and a safe integer as Python's int and any other number as a float, as Python
	 * wrote what `JSON.parse` read; `floats` writes every one as a float, as for `json.loads(text, parse_int=float)`. A `PythonFloat` is a float either way.
	 */
	readonly numbers?: "as-parsed" | "floats";
	/** `sort_keys=True`: keys by code point. */
	readonly sortKeys?: boolean;
	/** `separators=(",", ":")`. */
	readonly compact?: boolean;
	/** `indent=n`: each item on its own line, `n` spaces deeper per level. */
	readonly indent?: number;
}

/** Python's `json.dumps(value)` text, with the options Python's call had. */
export const pythonDumps = (value: PythonJson, options: DumpOptions = {}): string => {
	const floats = options.numbers === "floats";
	const item = options.compact === true || options.indent !== undefined ? "," : ", ";
	const key = options.compact === true ? ":" : ": ";

	const bracket = (open: string, items: readonly string[], close: string, depth: number): string => {
		if (items.length === 0) return `${open}${close}`;

		if (options.indent === undefined) return `${open}${items.join(item)}${close}`;
		const inner = `\n${" ".repeat(options.indent * (depth + 1))}`;

		return `${open}${inner}${items.join(`${item}${inner}`)}\n${" ".repeat(options.indent * depth)}${close}`;
	};

	const write = (json: PythonJson, depth: number): string =>
		matchJson(json, {
			null: () => "null",
			boolean: (flag) => (flag ? "true" : "false"),
			number: floats ? pythonFloat : pythonNumber,
			bigint: (int) => (floats ? pythonFloat(Number(int)) : String(int)),
			float: (float) => pythonFloat(float.value),
			string: pythonString,
			list: (items) =>
				bracket(
					"[",
					items.map((each) => write(each, depth + 1)),
					"]",
					depth,
				),
			fields: (fields) => {
				const entries = Object.entries(fields);
				const ordered = options.sortKeys === true ? entries.toSorted(([left], [right]) => byCodePoint(left, right)) : entries;

				return bracket(
					"{",
					ordered.map(([name, each]) => `${pythonString(name)}${key}${write(each, depth + 1)}`),
					"}",
					depth,
				);
			},
		});

	return write(value, 0);
};
