import { expect, test } from "bun:test";
import { corpusAudit } from "../src/distill/audit.ts";
import { capTaskShare, splitRuns, taskCap, taskOf } from "../src/distill/balance.ts";
import type { Example, TurnNote } from "../src/distill/examples.ts";
import { tokenStats } from "../src/distill/stats.ts";

const runs = (task: string, count: number, trained = 100) => Array.from({ length: count }, (_, index) => ({ id: `${task}-${index}`, task, trained }));

test("the task cap keeps whole runs in seeded order until no task has more than its share of trained tokens", () => {
	const corpus = [...runs("bench/T13", 8), ...runs("bench/T1", 2), ...runs("bench/T3", 1)];
	const kept = capTaskShare(corpus, 0.5, "seed");
	const t13 = [...kept].filter((id) => id.startsWith("bench/T13"));

	expect(t13).toHaveLength(3);
	expect(kept.size).toBe(6);
	expect(capTaskShare(corpus.toReversed(), 0.5, "seed")).toEqual(kept);
	expect(capTaskShare(corpus, 0.5, "other")).not.toEqual(kept);
	expect(capTaskShare(corpus, 1, "seed").size).toBe(corpus.length);
	expect(capTaskShare(runs("bench/T13", 5), 0.2, "seed").size).toBe(5);
});

test("the cap is the largest that keeps every task within the share, and the smallest task's tokens when the share is too small for the tasks", () => {
	expect(taskCap([300, 100, 100], 0.5)).toBeCloseTo(200);
	expect(taskCap([300, 100], 0.5)).toBe(100);
	expect(taskCap([400, 100], 0.4)).toBe(100);
	expect(taskCap([100, 100, 100], 0.5)).toBe(Number.POSITIVE_INFINITY);
});

test("the validation split holds out its share of runs, each task in proportion, never a task's only run, the same for the same seed", () => {
	const corpus = [...runs("bench/T13", 20), ...runs("bench/T1", 10), ...runs("bench/T8", 1)];
	const held = splitRuns(corpus, 0.1, "seed");
	const count = (task: string): number => [...held].filter((id) => id.startsWith(`${task}-`)).length;

	expect(held.size).toBe(3);
	expect([count("bench/T13"), count("bench/T1"), count("bench/T8")]).toEqual([2, 1, 0]);
	expect(splitRuns(corpus.toReversed(), 0.1, "seed")).toEqual(held);
	expect(splitRuns(corpus, 0, "seed").size).toBe(0);
});

test("free play runs count toward their objective, as every free play run on a template shares one task id", () => {
	expect(taskOf({ task: "free/T3", objective: "Dig straight down 5 blocks, then climb back out" })).toBe("free/T3:dig-straight-down-5");
	expect(taskOf({ task: "bench/T13", objective: "Make an iron sword." })).toBe("bench/T13");
});

test("the corpus audit counts tasks, text-only turns in play and trained, untrained idle turns and the thinking length of trained turns", () => {
	const note = (at: number, fate: TurnNote["fate"], textOnly: boolean, thinking: number): TurnNote => ({ run: "a", at, fate, textOnly, thinking, recovery: false, missing: [] });
	const example: Example = { messages: [], meta: { run: "a", kind: "segment", turns: [0, 1], tokens: 500, trained: 300 } };
	const notes = [note(0, "kept", false, 0), note(1, "kept", false, 200), note(2, "idle", true, 0), note(3, "kept", true, 40), note(4, "tail", true, 0)];

	const audit = corpusAudit([
		{ id: "a", task: "bench/T13", validation: false, kept: true, examples: [example], notes },
		{ id: "b", task: "bench/T13", validation: false, kept: false, examples: [example], notes: [] },
		{ id: "c", task: "bench/T1", validation: true, kept: true, examples: [{ ...example, meta: { ...example.meta, run: "c", trained: 100 } }], notes: [] },
	]);

	expect(audit.runs).toEqual({ exported: 3, kept: 2, validation: 1 });
	expect(audit.trained).toEqual({ beforeCap: 700, kept: 400 });
	expect(audit.tasks["bench/T13"]).toMatchObject({ exported: 2, kept: 1, train: 1, validation: 0, trained: 300, share: 0.75, textOnlyShare: 0.5 });
	expect(audit.turns).toEqual({ played: 4, textOnlyShare: 0.5, kept: 3, keptTextOnlyShare: 0.333, idle: 1, chatter: 0, tail: 1 });
	expect(audit.thinking).toMatchObject({ turns: 3, emptyShare: 0.333, p50: 40, max: 200 });
});

test("a share of 1 caps nothing, and the audit warns of a task over half of the trained tokens", () => {
	const corpus = [...runs("bench/T13", 16), ...runs("bench/T1", 1)];
	const example: Example = { messages: [], meta: { run: "a", kind: "segment", turns: [0], tokens: 500, trained: 100 } };
	const audited = (kept: ReadonlySet<string>) => corpus.map(({ id, task }) => ({ id, task, validation: false, kept: kept.has(id), examples: [example], notes: [] }));

	const uncapped = capTaskShare(corpus, 1, "seed");
	const warned = corpusAudit(audited(uncapped)).warnings;
	const capped = corpusAudit(audited(capTaskShare(corpus, 0.5, "seed")));

	expect(uncapped.size).toBe(corpus.length);
	expect(warned).toHaveLength(1);
	expect(warned[0]).toContain("bench/T13");
	expect(warned[0]).toContain("--task-share 0.5");
	expect(capped.warnings).toEqual([]);
});

test("a dry run's token stats leave out the tokens and the cost, which its whole-run windows would overstate", () => {
	const example: Example = { messages: [], meta: { run: "a", kind: "segment", turns: [0], tokens: 500, trained: 300 } };

	expect(tokenStats([example], false)).toEqual({ examples: 1, tokens: null, trained: 300, perExample: null, costUsd: null });
	expect(tokenStats([example]).tokens).toBe(500);
});
