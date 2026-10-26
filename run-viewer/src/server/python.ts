import { readFileSync } from "node:fs";
import { Predicate } from "effect";

/**
 * What the viewer's answers need to say exactly as `server.py` said them: Python's rounding, string lengths, whitespace, line splitting, text files and `json.dumps` text.
 * Request keys and report ids are hashes of that text, so a cached summary or a decision stays found.
 */

/** A JSON value as `JSON.parse` gives it. */
export type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [key: string]: Json };

const ROUNDING_DIGITS = 100;

/** Python's `round(x, digits)`: the decimal nearest the double's exact value, a tie to the even digit. */
export const pythonRound = (x: number, digits = 0): number => {
	if (!Number.isFinite(x) || Math.abs(x) >= 1e21) return x;
	const exact = Math.abs(x).toFixed(ROUNDING_DIGITS);
	const point = exact.indexOf(".");
	const kept = exact.slice(0, point + 1 + digits).replace(".", "");
	const rest = exact.slice(point + 1 + digits);
	const last = Number(kept.at(-1) ?? "0");
	const up = rest[0] !== undefined && (rest[0] > "5" || (rest[0] === "5" && (/[1-9]/.test(rest.slice(1)) || last % 2 === 1)));
	const scaled = BigInt(kept) + (up ? 1n : 0n);
	const text = scaled.toString().padStart(digits + 1, "0");
	const rounded = Number(digits === 0 ? text : `${text.slice(0, -digits)}.${text.slice(-digits)}`);

	return x < 0 ? -rounded : rounded;
};

/** Python's `int(datetime.fromisoformat(iso).timestamp() * 1000)`: the seconds as a float, then truncated milliseconds. */
export const isoMs = (iso: string): number => Math.trunc(((Date.parse(iso) * 1000) / 1e6) * 1000);

const SURROGATE = /[\uD800-\uDFFF]/;

/** The text's characters as Python counts them, one per code point. */
const codePoints = (text: string): ReadonlyArray<string> | undefined => (SURROGATE.test(text) ? Array.from(text) : undefined);

export const pythonLength = (text: string): number => codePoints(text)?.length ?? text.length;

/** Python's `text[start:end]` by code points, negative ends counting from the back. */
export const pythonSlice = (text: string, start: number, end?: number): string => {
	const points = codePoints(text);

	return points === undefined ? text.slice(start, end) : points.slice(start, end).join("");
};

export const clip = (text: string, limit: number): string => {
	const length = pythonLength(text);

	return length <= limit ? text : `${pythonSlice(text, 0, limit)} [... ${length - limit} more characters]`;
};

const PYTHON_SPACE = "\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

const EDGE_SPACE = new RegExp(`^[${PYTHON_SPACE}]+|[${PYTHON_SPACE}]+$`, "g");

/** Python's `str.strip()`, which strips more than `trim` and not U+FEFF. */
export const pythonStrip = (text: string): string => text.replace(EDGE_SPACE, "");

const LINE_ENDS: ReadonlySet<string> = new Set(["\n", "\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"]);

/** Python's `str.splitlines(keepends=True)`: each line keeps its end, and `\r\n` is one end. */
export const splitLines = (text: string): ReadonlyArray<string> => {
	const lines: Array<string> = [];
	let start = 0;

	for (let at = 0; at < text.length; at++) {
		if (!LINE_ENDS.has(text.charAt(at))) continue;

		if (text.startsWith("\r\n", at)) at++;
		lines.push(text.slice(start, at + 1));
		start = at + 1;
	}

	return start < text.length ? [...lines, text.slice(start)] : lines;
};

/** Python's `path.read_text(errors="replace")`: UTF-8 with bad bytes replaced, and `\r\n` and `\r` read as `\n`. Undefined when there is no such file. */
export const readText = (path: string): string | undefined => {
	try {
		return new TextDecoder().decode(readFileSync(path)).replace(/\r\n?/g, "\n");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
};

const ESCAPES: ReadonlyMap<string, string> = new Map([
	['"', '\\"'],
	["\\", "\\\\"],
	["\n", "\\n"],
	["\r", "\\r"],
	["\t", "\\t"],
	["\b", "\\b"],
	["\f", "\\f"],
]);

const pythonString = (text: string): string => `"${text.replace(/[\\"]|[^ -~]/g, (unit) => ESCAPES.get(unit) ?? `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;

/** Python's `float.__repr__`. */
const pythonFloat = (number: number): string => {
	if (Number.isNaN(number)) return "NaN";

	if (!Number.isFinite(number)) return number > 0 ? "Infinity" : "-Infinity";
	const sign = number < 0 || Object.is(number, -0) ? "-" : "";
	const [mantissa = "0", exponentText = "0"] = Math.abs(number).toExponential().split("e");
	const digits = mantissa.replace(".", "");
	const exponent = Number(exponentText);

	if (exponent < -4 || exponent >= 16) {
		const significand = digits.length === 1 ? digits : `${digits.slice(0, 1)}.${digits.slice(1)}`;

		return `${sign}${significand}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
	}

	if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;

	return `${sign}${digits.slice(0, exponent + 1).padEnd(exponent + 1, "0")}.${digits.slice(exponent + 1) || "0"}`;
};

/** A whole number is written as Python writes an int, since JSON readers make one of `3`; Python wrote `3.0` for a float, which `JSON.parse` cannot tell apart. */
const pythonNumber = (number: number): string => (Number.isSafeInteger(number) && !Object.is(number, -0) ? String(number) : pythonFloat(number));

const isList = (value: Json): value is ReadonlyArray<Json> => Array.isArray(value);

export const isFields = (value: Json | undefined): value is { readonly [key: string]: Json } => value !== undefined && value !== null && Predicate.isObject(value) && !Array.isArray(value);

/** Python's `value.get(key)` on a JSON value that may not be an object. */
export const fieldOf = (value: Json | undefined, key: string): Json | undefined => (isFields(value) ? value[key] : undefined);

const byCodePoint = (left: string, right: string): number => {
	const a = Array.from(left, (character) => character.codePointAt(0) ?? 0);
	const b = Array.from(right, (character) => character.codePointAt(0) ?? 0);

	for (let index = 0; index < Math.min(a.length, b.length); index++) {
		if (a[index] !== b[index]) return (a[index] ?? 0) - (b[index] ?? 0);
	}

	return a.length - b.length;
};

export interface DumpOptions {
	readonly sortKeys?: boolean;
	readonly compact?: boolean;
}

/** Python's `json.dumps(value)`, `sort_keys=True` with `sortKeys`, `separators=(",", ":")` with `compact`. */
export const pythonDumps = (value: Json, options: DumpOptions = {}): string => {
	const [item, key] = options.compact === true ? [",", ":"] : [", ", ": "];

	const write = (json: Json): string => {
		if (json === null) return "null";

		if (json === true) return "true";

		if (json === false) return "false";

		if (Predicate.isNumber(json)) return pythonNumber(json);

		if (Predicate.isString(json)) return pythonString(json);

		if (isList(json)) return `[${json.map(write).join(item)}]`;
		const entries = Object.entries(json);
		const ordered = options.sortKeys === true ? entries.toSorted(([left], [right]) => byCodePoint(left, right)) : entries;

		return `{${ordered.map(([name, field]) => `${pythonString(name)}${key}${write(field)}`).join(item)}}`;
	};

	return write(value);
};

const REPR_ESCAPES: ReadonlyMap<string, string> = new Map([
	["\\", "\\\\"],
	["\n", "\\n"],
	["\r", "\\r"],
	["\t", "\\t"],
]);

const pythonRepr = (text: string): string => {
	const quote = text.includes("'") && !text.includes('"') ? '"' : "'";

	const escape = (unit: string): string => {
		const code = unit.charCodeAt(0);

		return REPR_ESCAPES.get(unit) ?? (code < 0x20 || code === 0x7f ? `\\x${code.toString(16).padStart(2, "0")}` : unit);
	};

	const body = Array.from(text, escape).join("");

	return `${quote}${quote === "'" ? body.replaceAll("'", "\\'") : body}${quote}`;
};

/** Python's `str(value)` of a JSON value, as an f-string writes it. */
export const pythonStr = (value: Json | undefined): string => {
	const repr = (json: Json): string => {
		if (Predicate.isString(json)) return pythonRepr(json);

		if (isList(json)) return `[${json.map(repr).join(", ")}]`;

		if (json !== null && Predicate.isObject(json)) return `{${Object.entries(json).map(([name, field]) => `${pythonRepr(name)}: ${repr(field)}`).join(", ")}}`;

		return pythonStr(json);
	};

	if (value === undefined || value === null) return "None";

	if (value === true) return "True";

	if (value === false) return "False";

	if (Predicate.isString(value)) return value;

	if (Predicate.isNumber(value)) return pythonNumber(value);

	return repr(value);
};

/** Python's truth of a JSON value. */
export const truthy = (value: Json | undefined): boolean => {
	if (value === undefined || value === null || value === false || value === 0 || value === "") return false;

	if (isList(value)) return value.length > 0;

	return !Predicate.isObject(value) || Object.keys(value).length > 0;
};
