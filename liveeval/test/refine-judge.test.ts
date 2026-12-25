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
	expect(refused({ ...retire, evidence: [...retire.evidence, { run: "rcon shows the cave", what: "died" }] })).toBe("fairness lint: names RCON");
	expect(refused({ ...retire, retired: "wrong: rcon shows the cave is lit" })).toBe("fairness lint: names RCON");
});
