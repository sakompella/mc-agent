import { expect, test } from "bun:test";
import { corpusAudit } from "../src/distill/audit.ts";
import { type AuditedRun, capTaskShare, chooseCorpus, type Exported, seededOrder, splitRuns, taskCap, taskOf } from "../src/distill/balance.ts";
import type { Example, TurnNote } from "../src/distill/examples.ts";
import { tokenStats } from "../src/distill/stats.ts";

/** What the audit is asked for when the test is not about the split: `taskShare`, and no validation episode. */
const asked = (taskShare = 1) => ({ taskShare, summaryShare: 1, split: { requested: 0, attainable: 0 } });

const runs = (task: string, count: number, trained = 100) => Array.from({ length: count }, (_, index) => ({ id: `${task}-${index}`, task, episode: `${task}-${index}`, trained }));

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

test("--task-share is met by the runs kept, not only by the cap before the cut: 100 and 100 tokens, whichever seed orders the runs", () => {
	const corpus = [...[80, 40, 60].map((trained, index) => ({ id: `a-${index}`, task: "bench/A", trained })), { id: "b-0", task: "bench/B", trained: 100 }];

	for (const seed of ["a", "b", "c", "d", "e", "f"]) {
		const kept = capTaskShare(corpus, 0.5, seed);
		const tokens = (task: string): number => corpus.filter((run) => run.task === task && kept.has(run.id)).reduce((total, run) => total + run.trained, 0);

		expect([tokens("bench/A"), tokens("bench/B")]).toEqual([100, 100]);
	}
});

test("a task that cannot fill its cap with whole runs cuts the others again, until the tokens kept meet the share", () => {
	const corpus = [
		...[100, 100, 100].map((trained, index) => ({ id: `a-${index}`, task: "bench/A", trained })),
		...[70, 70].map((trained, index) => ({ id: `b-${index}`, task: "bench/B", trained })),
		...[50, 50, 50].map((trained, index) => ({ id: `c-${index}`, task: "bench/C", trained })),
	];

	const kept = capTaskShare(corpus, 0.4, "seed");
	const tokens = corpus.filter((run) => kept.has(run.id)).reduce((total, run) => total + run.trained, 0);
	const a = corpus.filter((run) => run.task === "bench/A" && kept.has(run.id)).reduce((total, run) => total + run.trained, 0);

	expect(a).toBeLessThanOrEqual(0.4 * tokens);
	expect(a).toBeGreaterThan(0);
});

test("when whole runs cannot meet the share, the first cut stands and the audit says the share was not met", () => {
	const corpus = [
		{ id: "a-0", task: "bench/A", trained: 100 },
		{ id: "b-0", task: "bench/B", trained: 80 },
	];

	const kept = capTaskShare(corpus, 0.5, "seed");
	const example = (trained: number): Example => ({ messages: [], meta: { run: "a", kind: "segment", turns: [0], tokens: trained, trained } });

	const audit = corpusAudit(
		corpus.map(({ id, task, trained }): AuditedRun => ({ id, task, episode: id, side: kept.has(id) ? "train" : "capped", trainedBeforeCap: trained, examples: [example(trained)], notes: [] })),
		asked(0.5),
	);

	expect(kept).toEqual(new Set(["b-0"]));
	expect(audit.taskShare).toEqual({ requested: 0.5, met: false });
	expect(audit.warnings).toHaveLength(2);
	expect(audit.warnings.every((warning) => warning.includes("bench/B"))).toBe(true);
	expect(audit.warnings[0]).toContain("--task-share asked for");
});

test("a re-cut chooses from each task's original runs: 90 and 80 against 80 and 30 at a share of 0.5 keeps 80 and 80", () => {
	const corpus = [
		{ id: "a-0", task: "bench/A", trained: 90 },
		{ id: "a-1", task: "bench/A", trained: 80 },
		{ id: "b-0", task: "bench/B", trained: 80 },
		{ id: "b-1", task: "bench/B", trained: 30 },
	];

	const example = (trained: number): Example => ({ messages: [], meta: { run: "a", kind: "segment", turns: [0], tokens: trained, trained } });

	for (const seed of ["a", "b", "c", "d"]) {
		const kept = capTaskShare(corpus, 0.5, seed);

		const audit = corpusAudit(
			corpus.map(({ id, task, trained }): AuditedRun => ({ id, task, episode: id, side: kept.has(id) ? "train" : "capped", trainedBeforeCap: trained, examples: [example(trained)], notes: [] })),
			asked(0.5),
		);

		expect(kept).toEqual(new Set(["a-1", "b-0"]));
		expect(audit.taskShare).toEqual({ requested: 0.5, met: true });
	}
});

test("runs whose tokens tie are chosen by the earliest places in seeded order: 70, 60, 40 and 30 under 100 keep 70 and 30", () => {
	const ids = seededOrder(
		["w", "x", "y", "z"].map((id) => ({ id })),
		"seed",
	).map((run) => run.id);

	const corpus = [...[70, 60, 40, 30].map((trained, index) => ({ id: ids[index] ?? "", task: "bench/A", trained })), { id: "b-0", task: "bench/B", trained: 100 }];
	const kept = capTaskShare(corpus, 0.5, "seed");

	expect(kept).toEqual(new Set([ids[0] ?? "", ids[3] ?? "", "b-0"]));
});

test("the cap is the largest that keeps every task within the share, and the smallest task's tokens when the share is too small for the tasks", () => {
	expect(taskCap([300, 100, 100], 0.5)).toBeCloseTo(200);
	expect(taskCap([300, 100], 0.5)).toBe(100);
	expect(taskCap([400, 100], 0.4)).toBe(100);
	expect(taskCap([100, 100, 100], 0.5)).toBe(Number.POSITIVE_INFINITY);
});

test("the validation split holds out its share of runs, each task in proportion, never a task's only run, the same for the same seed", () => {
	const corpus = [...runs("bench/T13", 20), ...runs("bench/T1", 10), ...runs("bench/T8", 1)];
	const held = splitRuns(corpus, 0.1, "seed").validation;
	const count = (task: string): number => [...held].filter((id) => id.startsWith(`${task}-`)).length;

	expect(held.size).toBe(3);
	expect([count("bench/T13"), count("bench/T1"), count("bench/T8")]).toEqual([2, 1, 0]);
	expect(splitRuns(corpus.toReversed(), 0.1, "seed").validation).toEqual(held);
	expect(splitRuns(corpus, 0, "seed").validation.size).toBe(0);
});

test("validation seats go only to tasks with an episode to spare, as many as asked for when there is room, and the split says how many it could not hold out", () => {
	const singletons = (count: number) => Array.from({ length: count }, (_, index) => runs(`bench/S${index}`, 1)).flat();

	const split = (corpus: ReturnType<typeof runs>, share: number) => {
		const { validation, count } = splitRuns(corpus, share, "seed");
		const tasks = Map.groupBy(corpus, (run) => run.task);

		return { held: validation.size, count, everyTaskTrains: [...tasks.values()].every((list) => list.some((run) => !validation.has(run.id))) };
	};

	expect(split([...runs("bench/T13", 10), ...singletons(5)], 0.1)).toEqual({ held: 2, count: { requested: 2, attainable: 2 }, everyTaskTrains: true });
	expect(split([...runs("bench/T13", 10), ...singletons(10)], 0.2)).toEqual({ held: 4, count: { requested: 4, attainable: 4 }, everyTaskTrains: true });
	expect(split(singletons(4), 0.5)).toEqual({ held: 0, count: { requested: 2, attainable: 0 }, everyTaskTrains: true });
	expect(corpusAudit([], { ...asked(), split: { requested: 2, attainable: 0 } }).episodes.validation).toEqual({ requested: 2, attainable: 0, actual: 0 });
});

test("the split holds out whole episodes: a team's players and a continued run's segments all go to one side, whatever order the runs come in", () => {
	const episode = (id: string, members: readonly string[]) => members.map((member) => ({ id: member, task: "bench/T13", episode: id }));
	const corpus = [...episode("team", ["team-p1", "team-p2", "team-p3", "team-p4", "team-p5"]), ...episode("first", ["first", "first-c1"]), ...episode("alone", ["alone"])];

	for (const seed of ["a", "b", "c", "d", "e", "f"]) {
		const held = splitRuns(corpus, 0.34, seed).validation;

		const sides = Map.groupBy(corpus, (run) => run.episode)
			.values()
			.map((members) => new Set(members.map((run) => held.has(run.id))).size)
			.toArray();

		expect(sides).toEqual([1, 1, 1]);
		expect(held.size).toBeGreaterThan(0);
		expect(splitRuns(corpus.toReversed(), 0.34, seed).validation).toEqual(held);
	}
});

/** An exported run of `task` with one example per entry of `trained`, of `kind`, and one empty turn's note. */
const exportedRun = (id: string, task: string, trained: readonly number[], kind: Example["meta"]["kind"] = "segment"): Exported => ({
	id,
	task,
	episode: id,
	examples: trained.map((tokens, at) => ({ messages: [], meta: { run: id, kind, turns: [at], tokens, trained: tokens } })),
	notes: [{ run: id, at: 0, fate: "empty", textOnly: true, thinking: 0, recovery: false, missing: [] }],
});

test("a run with no trained tokens, before or after summaries are sampled, is neither capped nor split but stays in the audit; a sole trained task keeps its runs and misses the share", () => {
	const choice = { summaryShare: 0, taskShare: 0.5, validationShare: 0.1, seed: "seed" };
	const chosen = chooseCorpus([exportedRun("a", "bench/A", [110]), exportedRun("b", "bench/B", []), exportedRun("c", "bench/C", [40], "summary")], choice);
	const audit = corpusAudit(chosen.runs, { ...choice, split: chosen.split });

	expect(chosen.runs.map((run) => [run.id, run.side, run.notes.length])).toEqual([
		["a", "train", 1],
		["b", "untrained", 1],
		["c", "untrained", 1],
	]);
	expect(audit.runs).toEqual({ exported: 3, untrained: 2, kept: 1, validation: 0, trimmed: 0 });
	expect(audit.trained.kept).toBe(110);
	expect(audit.taskShare.met).toBe(false);

	const none = chooseCorpus([exportedRun("b", "bench/B", []), exportedRun("c", "bench/C", [40], "summary")], choice);

	expect(none.runs.filter((run) => run.side === "train")).toEqual([]);
	expect(corpusAudit(none.runs, { ...choice, split: none.split })).toMatchObject({ trained: { kept: 0 }, taskShare: { met: null }, tasks: { "bench/B": { share: null } } });
});

test("summaries are trimmed to their share in each file after the task cap and the split, and the audit measures the files as written", () => {
	const withSummaries = (id: string, action: number, summaries: readonly number[]): Exported => {
		const run = exportedRun(id, "bench/A", [action]);

		return { ...run, examples: [...run.examples, ...exportedRun(id, "bench/A", summaries, "summary").examples.map((example, at) => ({ ...example, meta: { ...example.meta, turns: [10 + at] } }))] };
	};

	const corpus = [exportedRun("a0", "bench/A", [180]), withSummaries("a1", 40, [20, 20, 20, 20]), ...["b0", "b1", "c0", "c1"].map((id) => exportedRun(id, `bench/${id[0]?.toUpperCase()}`, [30]))];

	const shares = [0, 0.25, 1].map((summaryShare) => {
		const choice = { summaryShare, taskShare: 0.5, validationShare: 0.4, seed: "seed" };
		const chosen = chooseCorpus(corpus, choice);
		const audit = corpusAudit(chosen.runs, { ...choice, split: chosen.split });
		const written = chosen.runs.filter((run) => run.side === "train").flatMap((run) => run.examples);

		expect(chosen.runs.find((run) => run.id === "a0")?.side).toBe("capped");
		expect(audit.files.train.trained).toBe(written.reduce((total, example) => total + example.meta.trained, 0));

		return [audit.files.train.summaryShare, audit.files.validation.summaryShare, audit.files.all.summaryShare];
	});

	expect(shares).toEqual([
		[0, 0, 0],
		[0.167, 0, 0.111],
		[0.444, 0, 0.333],
	]);

	const beforeCap = [0, 0.4].map((validationShare) => {
		const choice = { summaryShare: 0.25, taskShare: 0.5, validationShare, seed: "seed" };
		const chosen = chooseCorpus(corpus, choice);

		return corpusAudit(chosen.runs, { ...choice, split: chosen.split }).trained.beforeCap;
	});

	expect(beforeCap).toEqual([420, 420]);

	const alone = chooseCorpus([exportedRun("x0", "bench/X", [100]), exportedRun("x1", "bench/X", [20], "summary")], { summaryShare: 0.25, taskShare: 1, validationShare: 0.5, seed: "seed" });
	const audit = corpusAudit(alone.runs, { summaryShare: 0.25, taskShare: 1, split: alone.split });

	expect(alone.runs.find((run) => run.id === "x1")?.side).toBe("trimmed");
	expect([audit.runs.trimmed, audit.episodes.validation.actual + audit.files.train.episodes]).toEqual([1, 1]);
});

test("free play runs count toward their objective, as every free play run on a template shares one task id", () => {
	expect(taskOf({ task: "free/T3", objective: "Dig straight down 5 blocks, then climb back out" })).toBe("free/T3:dig-straight-down-5");
	expect(taskOf({ task: "bench/T13", objective: "Make an iron sword." })).toBe("bench/T13");
});

test("the corpus audit counts tasks, text-only turns in play and trained, untrained idle turns and the thinking length of trained turns", () => {
	const note = (at: number, fate: TurnNote["fate"], textOnly: boolean, thinking: number): TurnNote => ({ run: "a", at, fate, textOnly, thinking, recovery: false, missing: [] });
	const example: Example = { messages: [], meta: { run: "a", kind: "segment", turns: [0, 1], tokens: 500, trained: 300 } };
	const notes = [note(0, "kept", false, 0), note(1, "kept", false, 200), note(2, "idle", true, 0), note(3, "kept", true, 40), note(4, "tail", true, 0)];

	const audit = corpusAudit(
		[
			{ id: "a", episode: "a", task: "bench/T13", side: "train", trainedBeforeCap: 300, examples: [example], notes },
			{ id: "b", episode: "b", task: "bench/T13", side: "capped", trainedBeforeCap: 300, examples: [example], notes: [] },
			{ id: "c", episode: "c", task: "bench/T1", side: "validation", trainedBeforeCap: 100, examples: [{ ...example, meta: { ...example.meta, run: "c", trained: 100 } }], notes: [] },
		],
		asked(),
	);

	expect(audit.runs).toEqual({ exported: 3, untrained: 0, kept: 2, validation: 1, trimmed: 0 });
	expect(audit.trained).toEqual({ beforeCap: 700, kept: 400 });
	expect(audit.tasks["bench/T13"]).toMatchObject({ exported: 2, kept: 1, train: 1, validation: 0, trained: 300, share: 0.75, textOnlyShare: 0.5 });
	expect(audit.turns).toEqual({ played: 4, textOnlyShare: 0.5, kept: 3, keptTextOnlyShare: 0.333, idle: 1, chatter: 0, falseClaim: 0, tail: 1 });
	expect(audit.thinking).toMatchObject({ turns: 3, emptyShare: 0.333, p50: 40, max: 200 });
});

test("a share of 1 caps nothing, and the audit warns of a task over half of the trained tokens", () => {
	const corpus = [...runs("bench/T13", 16), ...runs("bench/T1", 1)];
	const example: Example = { messages: [], meta: { run: "a", kind: "segment", turns: [0], tokens: 500, trained: 100 } };

	const audited = (kept: ReadonlySet<string>) =>
		corpus.map(({ id, task }): AuditedRun => ({ id, task, episode: id, side: kept.has(id) ? "train" : "capped", trainedBeforeCap: 100, examples: [example], notes: [] }));

	const uncapped = capTaskShare(corpus, 1, "seed");
	const warned = corpusAudit(audited(uncapped), asked()).warnings;
	const capped = corpusAudit(audited(capTaskShare(corpus, 0.5, "seed")), asked(0.5));

	expect(uncapped.size).toBe(corpus.length);
	expect(warned).toHaveLength(1);
	expect(warned[0]).toContain("bench/T13");
	expect(warned[0]).toContain("--task-share 0.5");
	expect(capped.warnings).toEqual([]);
});

test("a task with 10,001 of 20,000 trained tokens is over half, though its share rounds to 0.5", () => {
	const example = (trained: number): Example => ({ messages: [], meta: { run: "a", kind: "segment", turns: [0], tokens: trained, trained } });

	const audited = (big: number, small: number): AuditedRun[] => [
		{ id: "a", episode: "a", task: "bench/T13", side: "train", trainedBeforeCap: big, examples: [example(big)], notes: [] },
		{ id: "b", episode: "b", task: "bench/T1", side: "train", trainedBeforeCap: small, examples: [example(small)], notes: [] },
	];

	expect(corpusAudit(audited(10_001, 9_999), asked()).warnings).toHaveLength(1);
	expect(corpusAudit(audited(10_000, 10_000), asked()).warnings).toEqual([]);

	const [warning] = corpusAudit(audited(10_001, 9_999), asked(0.6)).warnings;

	expect(corpusAudit(audited(10_001, 9_999), asked(0.6)).warnings).toHaveLength(1);
	expect(warning).toContain("bench/T13");
	expect(warning).not.toContain("pass --task-share");
	expect(corpusAudit(audited(10_000, 10_000), asked(0.6)).warnings).toEqual([]);
});

test("a dry run's token stats leave out the tokens and the cost, which its whole-run windows would overstate", () => {
	const example: Example = { messages: [], meta: { run: "a", kind: "segment", turns: [0], tokens: 500, trained: 300 } };

	expect(tokenStats([example], false)).toEqual({ examples: 1, tokens: null, trained: 300, perExample: null, costUsd: null });
	expect(tokenStats([example]).tokens).toBe(500);
});
