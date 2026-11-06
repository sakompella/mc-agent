import { expect, test } from "bun:test";
import { continuations, groupSegments } from "../../src/view/segments.ts";
import type { RunSummary } from "../../src/wire.ts";

const run = (id: string, segment: RunSummary["segment"] = null): RunSummary => ({
	id,
	startedAt: 0,
	status: "finished",
	task: null,
	objective: null,
	set: null,
	frameSize: null,
	done: null,
	timeToDoneS: null,
	end: null,
	segment,
});

const later = (first: string, index: number) => run(`${first}-c${index}`, { index, first, previous: index === 1 ? first : `${first}-c${index - 1}` });

test("later segments follow their first segment by index, and the other runs keep their order", () => {
	const listed = [later("a", 2), run("b"), later("a", 1), run("a"), later("gone", 1)];

	expect(groupSegments(listed).map(({ id }) => id)).toEqual(["b", "a", "a-c1", "a-c2", "gone-c1"]);
	expect(continuations(listed, "a")).toBe(2);
	expect(continuations(listed, "b")).toBe(0);
});
