import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { scriptedRcon } from "@lamo/tools/testing/scripted-rcon";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type { PauseLine } from "../../sandbox/src/records.ts";
import { agentPauses } from "../src/availability.ts";
import { FREEZE, followPauses, type Span, UNFREEZE, unpaused } from "../src/pause.ts";
import { agentManifest } from "./fixtures.ts";

const LINES = new Map<string, PauseLine>([
	["rate-limit-wait", { t: "2026-10-27T00:00:00.000Z", kind: "rate-limit-wait", service: "anthropic", status: 429, wait_ms: 30000, retry_after_ms: null }],
	["rate-limit-resume", { t: "2026-10-27T00:00:30.000Z", kind: "rate-limit-resume", paused_ms: 30000 }],
	["control-lost", { t: "2026-10-27T00:00:20.000Z", kind: "control-lost", reason: "renewal lease elapsed", session: "s1", expires_at: null }],
	["control-regained", { t: "2026-10-27T00:00:40.000Z", kind: "control-regained", paused_ms: 20000 }],
	["control-give-up", { t: "2026-10-27T00:00:50.000Z", kind: "control-give-up", paused_ms: 30000 }],
]);

const line = (kind: string) => `${JSON.stringify(LINES.get(kind))}\n`;

test("the game is frozen while the agent waits out a rate limit, and neither the played time nor a half-written line counts it early", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pause-test-"));
	const events = join(directory, "events.jsonl");
	const rcon = scriptedRcon(() => "");
	const marks: Array<boolean> = [];

	try {
		const program = Effect.gen(function* () {
			const pauses = yield* followPauses(events, (frozen) => Effect.sync(() => marks.push(frozen)));

			yield* pauses.poll;
			yield* TestClock.adjust("10 seconds");
			yield* Effect.promise(() => Bun.write(events, `${line("rate-limit-wait")}{"kind": "rate-limit-res`));
			yield* pauses.poll;
			yield* TestClock.adjust("30 seconds");
			const during = yield* pauses.played;
			const pausedDuring = yield* pauses.pausedS;

			yield* Effect.promise(() => Bun.write(events, `${line("rate-limit-wait")}${line("rate-limit-resume")}`));
			yield* pauses.poll;
			yield* TestClock.adjust("5 seconds");

			return { during, pausedDuring, after: yield* pauses.played, paused: yield* pauses.pausedS, unresumed: yield* pauses.unresumed, waits: yield* pauses.waits };
		});

		const result = await Effect.runPromise(program.pipe(Effect.provide(rcon.layer), Effect.provide(TestClock.layer()), Effect.provide(BunServices.layer)));

		expect(result).toEqual({ during: 10, pausedDuring: 30, after: 15, paused: 30, unresumed: false, waits: { count: 1, waitS: 30 } });
		expect(rcon.commands).toEqual([FREEZE, UNFREEZE]);
		expect(marks).toEqual([true, false]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("the game stays frozen while a control outage and a rate-limit wait overlap, until both have ended", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pause-test-"));
	const events = join(directory, "events.jsonl");
	const rcon = scriptedRcon(() => "");

	try {
		const program = Effect.gen(function* () {
			const pauses = yield* followPauses(events, () => Effect.void);
			const write = (...kinds: string[]) => Effect.promise(() => Bun.write(events, kinds.map(line).join("")));

			yield* write("rate-limit-wait");
			yield* pauses.poll;
			yield* TestClock.adjust("10 seconds");
			yield* write("rate-limit-wait", "control-lost");
			yield* pauses.poll;
			yield* TestClock.adjust("10 seconds");
			yield* write("rate-limit-wait", "control-lost", "rate-limit-resume");
			yield* pauses.poll;
			yield* TestClock.adjust("10 seconds");
			yield* write("rate-limit-wait", "control-lost", "rate-limit-resume", "control-regained");
			yield* pauses.poll;
			yield* TestClock.adjust("5 seconds");

			return { played: yield* pauses.played, unresumed: yield* pauses.unresumed };
		});

		const result = await Effect.runPromise(program.pipe(Effect.provide(rcon.layer), Effect.provide(TestClock.layer()), Effect.provide(BunServices.layer)));

		expect(result).toEqual({ played: 5, unresumed: false });
		expect(rcon.commands).toEqual([FREEZE, UNFREEZE]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("the live and offline readers agree on the same lines: a control-give-up ends its outage and only a rate-limit wait left open is unresumed", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pause-test-"));
	const events = join(directory, "events.jsonl");
	const rcon = scriptedRcon(() => "");
	const manifest = { ...agentManifest, startedAt: "2026-10-27T00:00:00.000Z", endedAt: "2026-10-27T00:01:00.000Z" };

	try {
		const program = Effect.gen(function* () {
			const pauses = yield* followPauses(events, () => Effect.void);

			for (const lines of [
				["control-lost", "control-give-up"],
				["control-lost", "control-give-up", "rate-limit-wait"],
			]) {
				yield* Effect.promise(() => Bun.write(events, lines.map(line).join("")));
				yield* pauses.poll;
				const live = { unresumed: yield* pauses.unresumed, waits: yield* pauses.waits };
				const offline = yield* agentPauses(manifest, [], events);

				expect(live).toEqual({ unresumed: offline.unresumed, waits: offline.waits });
				expect(live.unresumed).toBe(lines.includes("rate-limit-wait"));
			}
		});

		await Effect.runPromise(program.pipe(Effect.provide(rcon.layer), Effect.provide(TestClock.layer()), Effect.provide(BunServices.layer)));
		expect(rcon.commands).toEqual([FREEZE]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("played time never runs backwards and loses exactly the paused time before it", () => {
	hegel.test((tc) => {
		const cuts = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: 1000 }), { maxSize: 10 })).toSorted((a, b) => a - b);
		const spans: Array<Span> = [];

		for (let i = 0; i + 1 < cuts.length; i += 2) spans.push([cuts[i] ?? 0, cuts[i + 1] ?? 0]);
		const times = tc.draw(gs.arrays(gs.integers({ minValue: 0, maxValue: 1200 }), { minSize: 2, maxSize: 10 })).toSorted((a, b) => a - b);
		const played = times.map((t) => unpaused(spans, undefined, t));

		expect(played.every((value, i) => i === 0 || value >= (played[i - 1] ?? 0))).toBe(true);
		expect(unpaused(spans, undefined, 1200)).toBe(1200 - spans.reduce((total, [start, end]) => total + end - start, 0));
	});
});
