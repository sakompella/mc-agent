import { type JsonCases, matchJson, type PythonJson } from "./json.ts";
import { pythonFloat, pythonNumber } from "./python-numbers.ts";

/** Python's order of two strings: by code point, where JavaScript's `<` compares UTF-16 units. */
export const byCodePoint = (left: string, right: string): number => {
	const a = Array.from(left, (character) => character.codePointAt(0) ?? 0);
	const b = Array.from(right, (character) => character.codePointAt(0) ?? 0);

	for (let index = 0; index < Math.min(a.length, b.length); index++) {
		if (a[index] !== b[index]) return (a[index] ?? 0) - (b[index] ?? 0);
	}

	return a.length - b.length;
};

const SURROGATE = /[\uD800-\uDFFF]/;

/** The text's characters as Python counts them, one per code point. */
const codePoints = (text: string): ReadonlyArray<string> | undefined => (SURROGATE.test(text) ? Array.from(text) : undefined);

/** Python's `len(text)`. */
export const pythonLength = (text: string): number => codePoints(text)?.length ?? text.length;

/** Python's `text[start:end]` by code points, negative ends counting from the back. */
export const pythonSlice = (text: string, start: number, end?: number): string => {
	const points = codePoints(text);

	return points === undefined ? text.slice(start, end) : points.slice(start, end).join("");
};

const PYTHON_SPACE = "\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

const EDGE_SPACE = new RegExp(`^[${PYTHON_SPACE}]+|[${PYTHON_SPACE}]+$`, "g");

/** Python's `str.strip()`, which strips more than `trim` and not U+FEFF. */
export const pythonStrip = (text: string): string => text.replace(EDGE_SPACE, "");

const LINE_ENDS: ReadonlySet<string> = new Set(["\n", "\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"]);

/** Python's `str.splitlines()`, or `str.splitlines(keepends=True)` with `keepEnds`: `\r\n` is one end, and a last end starts no line. */
export const splitLines = (text: string, options: { readonly keepEnds?: boolean } = {}): ReadonlyArray<string> => {
	const lines: Array<string> = [];
	let start = 0;

	for (let at = 0; at < text.length; at++) {
		if (!LINE_ENDS.has(text.charAt(at))) continue;
		const end = at;

		if (text.startsWith("\r\n", at)) at++;
		lines.push(text.slice(start, options.keepEnds === true ? at + 1 : end));
		start = at + 1;
	}

	return start < text.length ? [...lines, text.slice(start)] : lines;
};

const REPR_ESCAPES: ReadonlyMap<string, string> = new Map([
	["\\", "\\\\"],
	["\n", "\\n"],
	["\r", "\\r"],
	["\t", "\\t"],
]);

/** What `str.isprintable` refuses: other, separator and unassigned characters, but for the space. */
const UNPRINTABLE = /[\p{C}\p{Z}]/u;

const hex = (code: number, digits: number): string => code.toString(16).padStart(digits, "0");

const escapeCharacter = (character: string): string => {
	const code = character.codePointAt(0) ?? 0;

	if (character === " " || !UNPRINTABLE.test(character)) return character;

	if (code < 0x100) return `\\x${hex(code, 2)}`;

	return code < 0x10000 ? `\\u${hex(code, 4)}` : `\\U${hex(code, 8)}`;
};

const stringRepr = (text: string): string => {
	const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
	const body = Array.from(text, (character) => REPR_ESCAPES.get(character) ?? escapeCharacter(character)).join("");

	return `${quote}${quote === "'" ? body.replaceAll("'", "\\'") : body}${quote}`;
};

const REPR: JsonCases<string> = {
	null: () => "None",
	boolean: (flag) => (flag ? "True" : "False"),
	number: pythonNumber,
	bigint: String,
	float: (float) => pythonFloat(float.value),
	string: stringRepr,
	list: (items) => `[${items.map((each) => pythonRepr(each)).join(", ")}]`,
	fields: (fields) =>
		`{${Object.entries(fields)
			.map(([name, each]) => `${stringRepr(name)}: ${pythonRepr(each)}`)
			.join(", ")}}`,
};

/** Python's `repr(value)` of a JSON value, a safe integer as an int and any other number as a float; a missing value is `None`, as `dict.get` gives it. */
export const pythonRepr = (value: PythonJson | undefined): string => matchJson(value ?? null, REPR);

/** Python's `str(value)`, as an f-string writes it: a string as itself, anything else as its `repr`. */
export const pythonStr = (value: PythonJson | undefined): string => matchJson(value ?? null, { ...REPR, string: (text) => text });
