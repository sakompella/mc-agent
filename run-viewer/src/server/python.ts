import { readFileSync } from "node:fs";
import { Predicate } from "effect";
import type { Json } from "@lamo/core/json";
import { pythonLength, pythonSlice } from "@lamo/core/python-text";

/**
 * What the viewer's answers need to say exactly as the Python viewer (`run-viewer/server.py` at tag `python-final`) said them, beside `@lamo/core`'s Python text: times, clipped text, text files and truth.
 * Request keys and report ids are hashes of that text, so a cached summary or a decision stays found.
 */

/** Python's `int(datetime.fromisoformat(iso).timestamp() * 1000)`: the seconds as a float, then truncated milliseconds. */
export const isoMs = (iso: string): number => Math.trunc(((Date.parse(iso) * 1000) / 1e6) * 1000);

export const clip = (text: string, limit: number): string => {
	const length = pythonLength(text);

	return length <= limit ? text : `${pythonSlice(text, 0, limit)} [... ${length - limit} more characters]`;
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

/** Python's truth of a JSON value. */
export const truthy = (value: Json | undefined): boolean => {
	if (value === undefined || value === null || value === false || value === 0 || value === "") return false;

	if (Array.isArray(value)) return value.length > 0;

	return !Predicate.isObject(value) || Object.keys(value).length > 0;
};
