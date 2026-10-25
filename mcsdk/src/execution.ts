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

/** What a program says of itself: the span in `MCSDK_PARENT` (the bash command that started it), and the program bun runs and its source, unless the source is too long to send. */
export const programHello = (): Hello => {
	const path = process.argv[1];
	const source = path === undefined ? null : readSource(path);
	const parent = process.env.MCSDK_PARENT;
	const hello: Hello = {};

	if (parent !== undefined && parent !== "") hello.parent = parent;

	if (path !== undefined) hello.program = { path, source: source !== null && JSON.stringify(source).length <= MAX_SOURCE_JSON ? source : null };

	return hello;
};
