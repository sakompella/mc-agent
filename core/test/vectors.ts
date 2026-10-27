import { readFileSync } from "node:fs";
import type { Json } from "../src/json.ts";

export interface Vector {
	readonly case: Json;
	readonly python: Json;
}

const pathOf = (name: string): string => `${import.meta.dir}/vectors/${name}.jsonl`;

/** Python 3.14's answers, frozen before Python left the repo. */
export const readVectors = (name: string): Vector[] =>
	readFileSync(pathOf(name), "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line));
