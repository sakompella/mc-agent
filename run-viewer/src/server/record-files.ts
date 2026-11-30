import { statSync } from "node:fs";
import { contentLines } from "@lamo/core/lines";
import { readText } from "./python.ts";

export const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

export const isDirectory = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** The lines of a JSON-lines file, none when it is missing; a line the parser refuses, like the half line a live writer leaves, is skipped. */
export const jsonLines = <T>(path: string, parse: (line: string) => T | undefined): ReadonlyArray<T> =>
	contentLines(readText(path) ?? "").flatMap((line) => {
		const parsed = parse(line);

		return parsed === undefined ? [] : [parsed];
	});
