import { expect, test } from "bun:test";
import type { Entry } from "../src/library-files.ts";
import { type Edit, judge } from "../src/refine-judge.ts";

test("a retire is refused when its reason or its evidence holds what a player cannot know, as an update's text is", () => {
	const path = "learnings/night-caves.md";
	const held: Entry = { path, description: "Stay out of caves at night", source: "refine", run: null, prints: null, retired: null, evidence: [], body: "Wait for day." };
	const retire: Edit = { op: "retire", path, retired: "wrong: day is no safer", evidence: [{ run: "r", what: "died in a cave at noon" }], reason: "wrong" };
	const refused = (edit: Edit) => judge([edit], [held], new Set(["r"]))[0]?.refused;

	expect(refused(retire)).toBeNull();
	expect(refused({ ...retire, evidence: [{ run: "r", what: "died at 1204, 64, -388" }] })).toBe("fairness lint: has coordinates (three numbers in a row)");
	expect(refused({ ...retire, retired: "wrong: rcon shows the cave is lit" })).toBe("fairness lint: names RCON");
});

test("evidence names each run by its id alone, whatever words the id is made of", () => {
	const run = "20261121-232653-free-t13-w1-seed-terra";

	const edit = (...runs: ReadonlyArray<string>): Edit => ({
		op: "add",
		path: "learnings/night-caves.md",
		description: "Stay out of caves at night",
		content: "Wait for day.",
		evidence: runs.map((each) => ({ run: each, what: "died in a cave" })),
		reason: "r",
	});

	const refused = (...runs: ReadonlyArray<string>) => judge([edit(...runs)], [], new Set([run]))[0]?.refused;

	expect(refused(run, "20261120-101010-bench-T8-1")).toBeNull();
	expect(refused(run, "rcon shows the cave at 1204, 64, -388")).toBe("evidence names each run by its id alone");
});
