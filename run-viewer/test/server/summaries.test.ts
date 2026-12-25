import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Duration, Effect, Layer, Schedule } from "effect";
import { TestClock } from "effect/testing";
import type { Json } from "@lamo/core/json";
import { type Reply, SummaryCallFailed, SummaryModel, Summarizer } from "../../src/server/summaries.ts";
import type { Run, Summaries } from "../../src/wire.ts";

const START = 1_793_000_000_000;

const MINUTE = 60_000;

/** A finished run that wrote a long program every two minutes for ten minutes. */
const RUN: Run = {
	id: "20261026-summaries",
	startedAt: START,
	endedAt: START + 10 * MINUTE,
	status: "finished",
	objective: "Build a house.",
	model: "claude-sonnet-5-5",
	set: "lamo",
	frameSize: null,
	segment: null,
	nextSegment: null,
	evaluator: null,
	latency: {},
	resources: [],
	moments: Array.from({ length: 5 }, (_, index) => ({
		kind: "tool" as const,
		id: `call-${index}`,
		at: START + index * 2 * MINUTE + 1000,
		end: START + index * 2 * MINUTE + 2000,
		name: "write",
		args: { path: `/work/step-${index}.ts`, content: Array.from({ length: 30 }, (_, line) => `console.log("step ${index} line ${line}");`).join("\n") },
		ok: true,
		result: "written",
	})),
};

let roots: Array<string> = [];

const cacheRoot = (): string => {
	const root = mkdtempSync(join(tmpdir(), "summaries-test-"));
	roots.push(root);

	return root;
};

afterEach(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
	roots = [];
});

/** A model that answers each request with a line or paragraph naming it, and remembers what it was asked. */
const fakeModel = (
	reply: (body: Json, asked: number) => Effect.Effect<Reply, SummaryCallFailed> = (body) => Effect.succeed({ output: JSON.stringify(answerTo(body)), inputTokens: 10, outputTokens: 5 }),
) => {
	const asked: Array<Json> = [];

	const layer = Layer.succeed(
		SummaryModel,
		SummaryModel.of({
			ask: (body) =>
				Effect.suspend(() => {
					asked.push(body);

					return reply(body, asked.length);
				}),
		}),
	);

	return { asked, layer };
};

const kindOf = (body: Json): string => (JSON.stringify(body).includes('"name":"call"') ? "call" : "story");

const answerTo = (body: Json): Json => (kindOf(body) === "call" ? { line: "It writes a step." } : { paragraph: "The agent wrote its steps." });

const viewWith = <A>(root: string, cap: number, model: Layer.Layer<SummaryModel> | undefined, use: (view: Effect.Effect<Summaries>) => Effect.Effect<A>, run: Run = RUN): Promise<A> =>
	Summarizer.use((summarizer) => use(summarizer.view(run))).pipe(
		Effect.provide(model === undefined ? Summarizer.layer(root, cap) : Summarizer.layerWithModel(root, cap).pipe(Layer.provide(model))),
		Effect.runPromise,
	);

/** Views until nothing is pending, as the page polls. */
const settled = (view: Effect.Effect<Summaries>) =>
	view.pipe(Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (summaries) => summaries.pending === 0 }), Effect.timeout("5 seconds"), Effect.orDie);

test("with a model, every call line and story paragraph is made once, even for pages viewing at the same time", async () => {
	const model = fakeModel();
	const summaries = await viewWith(cacheRoot(), 1_000_000, model.layer, (view) => Effect.all([view, view, view, view], { concurrency: "unbounded" }).pipe(Effect.andThen(settled(view))));

	expect(summaries.state).toBe("on");
	expect(summaries.calls.map((call) => call.call)).toEqual(RUN.moments.flatMap((moment) => (moment.kind === "tool" ? [moment.id] : [])));
	expect(summaries.stories.length).toBeGreaterThan(0);
	expect(summaries.stories.every((story) => story.text === "The agent wrote its steps.")).toBe(true);
	expect(new Set(model.asked.map((body) => JSON.stringify(body))).size).toBe(model.asked.length);
	expect(model.asked.length).toBe(summaries.calls.length + summaries.stories.length);
	expect(summaries.spend).toEqual({ calls: model.asked.length, inputTokens: 10 * model.asked.length, outputTokens: 5 * model.asked.length });
});

/** A finished run that wrote a program every minute for an hour: a call line each and a story paragraph about every three minutes. */
const LONG: Run = {
	...RUN,
	id: "20261026-summaries-long",
	endedAt: START + 60 * MINUTE,
	moments: Array.from({ length: 60 }, (_, index) => ({
		kind: "tool" as const,
		id: `call-${index}`,
		at: START + index * MINUTE + 1000,
		end: START + index * MINUTE + 2000,
		name: "write",
		args: { path: `/work/step-${index}.ts`, content: Array.from({ length: 30 }, (_, line) => `console.log("step ${index} line ${line}");`).join("\n") },
		ok: true,
		result: "written",
	})),
};

test("windows are summarized independently, several calls at once, and all of them complete", async () => {
	let inFlight = 0;
	let widest = 0;
	const answers: Array<string> = [];

	const model = fakeModel((body, asked) =>
		Effect.gen(function* () {
			inFlight += 1;
			widest = Math.max(widest, inFlight);
			yield* Effect.sleep("20 millis");
			inFlight -= 1;
			const text = `Paragraph ${asked}.`;
			answers.push(text);

			return { output: JSON.stringify(kindOf(body) === "call" ? { line: `Line ${asked}.` } : { paragraph: text }), inputTokens: 10, outputTokens: 5 };
		}),
	);

	const summaries = await viewWith(cacheRoot(), 1_000_000, model.layer, settled, LONG);
	const stories = model.asked.filter((body) => kindOf(body) === "story");

	expect(summaries.stories.length).toBeGreaterThan(6);
	expect(summaries.calls.length).toBe(60);
	expect(widest).toBeGreaterThan(1);
	expect(widest).toBeLessThanOrEqual(6);
	expect(stories.length).toBe(summaries.stories.length);
	expect(stories.every((body) => answers.every((text) => !JSON.stringify(body).includes(text)))).toBe(true);
	expect(stories.every((body) => JSON.stringify(body).includes("Build a house."))).toBe(true);
});

test("summaries already in the cache are served from it, without asking the model again, and with summaries off", async () => {
	const root = cacheRoot();
	const first = await viewWith(root, 1_000_000, fakeModel().layer, settled);
	const again = fakeModel();
	const cached = await viewWith(root, 1_000_000, again.layer, settled);
	const off = await viewWith(root, 1_000_000, undefined, (view) => view);

	expect(again.asked).toEqual([]);
	expect(cached).toMatchObject({ state: "on", pending: 0, calls: first.calls, stories: first.stories });
	expect(off).toMatchObject({ state: "off", pending: 0, calls: first.calls, stories: first.stories });
});

test("a run whose cap the next call would pass is capped and asks nothing", async () => {
	const model = fakeModel();
	const summaries = await viewWith(cacheRoot(), 10, model.layer, (view) => view);

	expect(summaries.state).toBe("capped");
	expect(summaries.pending).toBeGreaterThan(0);
	expect(model.asked).toEqual([]);
});

test("the tokens a call reports count toward the cap, so a run stops being summarized when it is spent", async () => {
	const cap = 20_000;
	const model = fakeModel((body) => Effect.succeed({ output: JSON.stringify(answerTo(body)), inputTokens: cap, outputTokens: 0 }));

	const summaries = await viewWith(cacheRoot(), cap, model.layer, (view) =>
		view.pipe(Effect.repeat({ schedule: Schedule.spaced("1 millis"), until: (current) => current.state === "capped" }), Effect.timeout("5 seconds"), Effect.orDie),
	);

	expect(model.asked.length).toBe(1);
	expect(summaries).toMatchObject({ state: "capped", spend: { calls: 1, inputTokens: cap, outputTokens: 0 } });
});

test("a failed call counts no tokens toward the cap, is shown, and is not retried at once", async () => {
	const model = fakeModel(() => Effect.fail(new SummaryCallFailed({ reason: "HttpError: 429" })));

	const summaries = await viewWith(cacheRoot(), 1_000_000, model.layer, (view) =>
		view.pipe(Effect.repeat({ schedule: Schedule.spaced("1 millis"), until: (current) => current.error !== null }), Effect.timeout("5 seconds"), Effect.orDie),
	);

	expect(model.asked.length).toBe(1);
	expect(summaries).toMatchObject({ state: "on", error: "HttpError: 429", spend: { calls: 1, inputTokens: 0, outputTokens: 0 } });
	expect(summaries.pending).toBeGreaterThan(0);
});

test("a reply that reports no usage counts no tokens", async () => {
	const model = fakeModel((body) => Effect.succeed({ output: JSON.stringify(answerTo(body)), inputTokens: undefined, outputTokens: undefined }));
	const summaries = await viewWith(cacheRoot(), 1_000_000, model.layer, settled);

	expect(summaries.spend).toMatchObject({ inputTokens: 0, outputTokens: 0 });
	expect(summaries.spend.calls).toBeGreaterThan(0);
});

test("failed calls in a row wait 30 s, 2 min and 10 min, then stop until the run asks for something new", async () => {
	const model = fakeModel(() => Effect.fail(new SummaryCallFailed({ reason: "HttpError: 429" })));

	const later: Run = {
		...RUN,
		moments: [
			...RUN.moments,
			{
				kind: "tool",
				id: "call-new",
				at: START + 9 * MINUTE,
				end: START + 9 * MINUTE + 1000,
				name: "write",
				args: { path: "/work/new.ts", content: Array.from({ length: 30 }, (_, line) => `console.log("new line ${line}");`).join("\n") },
				ok: true,
				result: "written",
			},
		],
	};

	const askedAfter = await Summarizer.use((summarizer) =>
		Effect.gen(function* () {
			const asked: Array<number> = [];

			const step = (wait: Duration.Input) =>
				TestClock.adjust(wait).pipe(
					Effect.andThen(summarizer.view(RUN)),
					Effect.andThen(TestClock.adjust(0)),
					Effect.andThen(TestClock.adjust(0)),
					Effect.tap(() => Effect.sync(() => asked.push(model.asked.length))),
				);

			yield* step(0);
			yield* step("29 seconds");
			yield* step("1 second");
			yield* step("2 minutes");
			yield* step("10 minutes");
			yield* step("1 hour");
			yield* summarizer.view(later).pipe(Effect.andThen(TestClock.adjust(0)), Effect.andThen(TestClock.adjust(0)));
			asked.push(model.asked.length);

			return asked;
		}),
	).pipe(Effect.provide(Summarizer.layerWithModel(cacheRoot(), 1_000_000).pipe(Layer.provide(model.layer))), Effect.provide(TestClock.layer()), Effect.runPromise);

	expect(askedAfter).toEqual([1, 1, 2, 3, 4, 4, 5]);
});

test("an answer that cannot be saved is a failed call, so the model is asked again only after the waits, and then no more", async () => {
	const root = cacheRoot();

	const model = fakeModel((body) => {
		// The cache is written to this path before it is renamed, so a directory here fails every later save.
		mkdirSync(join(root, `${RUN.id}.tmp`), { recursive: true });

		return Effect.succeed({ output: JSON.stringify(answerTo(body)), inputTokens: 10, outputTokens: 5 });
	});

	const { asked, last } = await Summarizer.use((summarizer) =>
		Effect.gen(function* () {
			const asked: Array<number> = [];

			for (const wait of ["0 seconds", "29 seconds", "1 second", "2 minutes", "10 minutes", "1 hour"] as const) {
				yield* TestClock.adjust(wait).pipe(Effect.andThen(summarizer.view(RUN)), Effect.andThen(TestClock.adjust(0)), Effect.andThen(TestClock.adjust(0)));
				asked.push(model.asked.length);
			}

			return { asked, last: yield* summarizer.view(RUN) };
		}),
	).pipe(Effect.provide(Summarizer.layerWithModel(root, 1_000_000).pipe(Layer.provide(model.layer))), Effect.provide(TestClock.layer()), Effect.runPromise);

	expect(asked).toEqual([1, 1, 2, 3, 4, 4]);
	expect(last.error).toContain("the summary could not be saved");
});

test("a cache that goes bad after its run was viewed stops that run's summaries and no other's", async () => {
	const root = cacheRoot();
	const other: Run = { ...RUN, id: "20261026-summaries-other" };

	const model = fakeModel((body, asked) =>
		Effect.sync(() => {
			if (asked === 1) writeFileSync(join(root, `${RUN.id}.json`), "{ cut short");

			return { output: JSON.stringify(answerTo(body)), inputTokens: 10, outputTokens: 5 };
		}),
	);

	const summaries = await Summarizer.use((summarizer) => summarizer.view(RUN).pipe(Effect.andThen(Effect.sleep("50 millis")), Effect.andThen(settled(summarizer.view(other))))).pipe(
		Effect.provide(Summarizer.layerWithModel(root, 1_000_000).pipe(Layer.provide(model.layer))),
		Effect.runPromise,
	);

	expect(summaries.pending).toBe(0);
	expect(readFileSync(join(root, `${RUN.id}.json`), "utf8")).toBe("{ cut short");
});

/** Every view of a run as the page polls, until nothing is pending. */
const viewsUntilSettled = (view: Effect.Effect<Summaries>) =>
	Effect.gen(function* () {
		const seen: Array<Summaries> = [];

		yield* view.pipe(
			Effect.tap((summaries) => Effect.sync(() => seen.push(summaries))),
			Effect.repeat({ schedule: Schedule.spaced("5 millis"), until: (summaries) => summaries.pending === 0 }),
			Effect.timeout("10 seconds"),
			Effect.orDie,
		);

		return seen;
	});

const slowModel = () => fakeModel((body) => Effect.sleep("15 millis").pipe(Effect.as({ output: JSON.stringify(answerTo(body)), inputTokens: 10, outputTokens: 5 })));

test("a finished run's stories are given whole: none while some windows are unanswered, then all of them", async () => {
	const seen = await viewWith(cacheRoot(), 1_000_000, slowModel().layer, viewsUntilSettled, LONG);
	const last = seen[seen.length - 1];

	expect(seen.some((summaries) => summaries.storyProgress.answered > 0 && summaries.storyProgress.answered < summaries.storyProgress.total)).toBe(true);
	expect(seen.every((summaries) => summaries.stories.length === 0 || summaries.stories.length === summaries.storyProgress.total)).toBe(true);
	expect(last?.stories.length).toBe(last?.storyProgress.total);
	expect(last?.stories.length).toBeGreaterThan(6);
});

/** A run still going that wrote a program a minute for `minutes`, an hour after it started. */
const livePrefix = (minutes: number): Run => ({
	...LONG,
	id: "20261026-summaries-live",
	startedAt: Date.now() - 60 * MINUTE,
	endedAt: 0,
	status: "running",
	moments: LONG.moments
		.slice(0, minutes)
		.map((moment) => (moment.kind === "tool" ? { ...moment, at: moment.at - START + Date.now() - 60 * MINUTE, end: moment.end - START + Date.now() - 60 * MINUTE } : moment)),
});

test("a live run's new windows join its stories together once all of the batch are answered", async () => {
	const early = livePrefix(10);
	const later: Run = { ...livePrefix(30), startedAt: early.startedAt, moments: livePrefix(30).moments.map((moment, index) => early.moments[index] ?? moment) };

	const [first, seen] = await Summarizer.use((summarizer) =>
		Effect.gen(function* () {
			const settledEarly = yield* settled(summarizer.view(early));
			const views = yield* viewsUntilSettled(summarizer.view(later));

			return [settledEarly, views] as const;
		}),
	).pipe(Effect.provide(Summarizer.layerWithModel(cacheRoot(), 1_000_000).pipe(Layer.provide(slowModel().layer))), Effect.runPromise);

	const after = seen.map((summaries) => summaries.stories.length);
	const final = after[after.length - 1] ?? 0;

	expect(first.stories.length).toBeGreaterThan(0);
	expect(seen.some((summaries) => summaries.storyProgress.total > summaries.storyProgress.answered)).toBe(true);
	expect(new Set(after)).toEqual(new Set([first.stories.length, final]));
	expect(final).toBeGreaterThan(first.stories.length);
});

/** A cache as the viewer wrote it before 14b2eb1: each window's answer keyed by a request holding the paragraph before it and no objective. */
const OLD_WINDOWS = [
	{ kind: "story", start: START, end: START + 60_000, evidence: "agent said: I will build a house.\nran bash:\nls\n-> a.ts" },
	{ kind: "story", start: START + 60_000, end: START + 120_000, evidence: "agent said: The wall is up.\nbash 2 ended: exit 0" },
];

const OLD_CACHE = {
	windows: OLD_WINDOWS,
	answers: {
		"0f9f2acd0e0ba4945a568e3dce9e88846edf4cb627fd1ede927c19f6fda82ff8": { kind: "story", answer: { paragraph: "The agent listed its files and planned a house." } },
		"5c58935f47c481ca399e111006e1c10009f3f49052eb721a056e987e8da653c5": { kind: "story", answer: { paragraph: "It raised a wall." } },
	},
	attempts: [],
};

test("story answers cached before the request dropped the previous paragraph for the objective are served and not asked again", async () => {
	const root = cacheRoot();
	const old: Run = { ...RUN, id: "20261026-summaries-old", endedAt: START + 120_000, moments: [] };
	writeFileSync(join(root, `${old.id}.json`), JSON.stringify(OLD_CACHE));
	const model = fakeModel();
	const first = await viewWith(root, 1_000_000, model.layer, settled, old);
	const again = await viewWith(root, 1_000_000, model.layer, settled, old);

	expect(model.asked).toEqual([]);
	expect(first.stories.map((story) => story.text)).toEqual(["The agent listed its files and planned a house.", "It raised a wall."]);
	expect(again.stories).toEqual(first.stories);
	expect(Object.keys(JSON.parse(readFileSync(join(root, `${old.id}.json`), "utf8")).answers).length).toBe(4);
});

test("a successful sibling on a retry leaves the slower failure eligible for another attempt", async () => {
	let first: string | undefined;
	let attempts = 0;

	const model = fakeModel((body) => {
		const key = JSON.stringify(body);
		first ??= key;

		if (key === first) {
			attempts += 1;
			const failed = Effect.fail(new SummaryCallFailed({ reason: "HttpError: 429" }));

			if (attempts === 1) return failed;

			if (attempts === 2) return Effect.sleep("10 millis").pipe(Effect.andThen(failed));
		}

		return Effect.succeed({ output: JSON.stringify(answerTo(body)), inputTokens: 1, outputTokens: 1 });
	});

	const result = await Summarizer.use((summarizer) =>
		Effect.gen(function* () {
			const step = (wait: Duration.Input) => TestClock.adjust(wait).pipe(Effect.andThen(summarizer.view(RUN)), Effect.andThen(TestClock.adjust(0)), Effect.andThen(TestClock.adjust(0)));

			yield* step(0);
			yield* step("30 seconds");
			yield* step("10 millis");
			const mixed = yield* summarizer.view(RUN);
			expect(mixed.pending).toBeGreaterThan(0);
			expect(mixed.spend.calls).toBeGreaterThan(2);
			yield* step("2 minutes");

			return yield* summarizer.view(RUN);
		}),
	).pipe(Effect.provide(Summarizer.layerWithModel(cacheRoot(), 1_000_000).pipe(Layer.provide(model.layer))), Effect.provide(TestClock.layer()), Effect.runPromise);

	expect(attempts).toBe(3);
	expect(result.pending).toBe(0);
	expect(result.stories).toHaveLength(result.storyProgress.total);
});
