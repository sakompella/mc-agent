import { readFileSync } from "node:fs";
import type { Hello } from "./client.ts";

/** The most of a program's source `hello` carries, in characters, as JSON. */
const MAX_SOURCE_JSON = 48_000;

const readSource = (path: string): string | null => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
};

const entry = process.argv[1];

/**
 * The entry program's source, read once when this module is first evaluated. Imports are evaluated before the importing module's body, so a program
 * that imports `mcsdk` is read before any of its own code runs, and rewriting its file later does not change what its execution reports.
 */
const entrySource = entry === undefined ? null : readSource(entry);

/** What a program says of itself: the span in `MCSDK_PARENT` (the bash command that started it), and the program bun runs and its source, unless the source is too long to send. */
export const programHello = (): Hello => {
	const parent = process.env.MCSDK_PARENT;
	const hello: Hello = {};

	if (parent !== undefined && parent !== "") hello.parent = parent;

	if (entry !== undefined) {
		hello.program = { path: entry };

		if (entrySource !== null && JSON.stringify(entrySource).length <= MAX_SOURCE_JSON) hello.program.source = entrySource;
	}

	return hello;
};
