import { readFileSync, writeFileSync } from "node:fs";
import type { Json } from "../src/json.ts";

export interface Vector {
	readonly case: Json;
	readonly python: Json;
}

const pathOf = (name: string): string => `${import.meta.dir}/vectors/${name}.jsonl`;

/** Python's answers kept from `bun core/test/freeze.ts`, which the tests check without Python. */
export const readVectors = (name: string): Vector[] =>
	readFileSync(pathOf(name), "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line));

export const writeVectors = (name: string, vectors: ReadonlyArray<Vector>): void => writeFileSync(pathOf(name), vectors.map((vector) => `${JSON.stringify(vector)}\n`).join(""));
