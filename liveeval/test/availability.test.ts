import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import type { PauseLine, TraceLine } from "../../sandbox/src/records.ts";
import { agentPauses, availabilityOf, frozenS, outagesOf, startedOffWorld, statusOf } from "../src/availability.ts";
import { agentManifest } from "./fixtures.ts";

const START = Date.parse("2026-11-21T12:00:00.000Z");

const iso = (s: number): string => new Date(START + s * 1000).toISOString();

/** A finished run's manifest, started at 0 s and ended at `endS`. */
const manifest = (endS: number) => ({ ...agentManifest, startedAt: iso(0), endedAt: iso(endS) });

const line = (kind: TraceLine["kind"], name: string, startS: number, status: TraceLine["status"], attrs: TraceLine["attrs"] = {}, endS = startS): TraceLine => ({
	run: "r",
	execution: null,
	span: `${name}-${startS}`,
	parent: null,
	kind,
	name,
	start: iso(startS),
	end: iso(endS),
	status,
	attrs,
});

const wait = (s: number): PauseLine => ({ t: iso(s), kind: "rate-limit-wait", service: "main", status: 429, wait_ms: 32_000, retry_after_ms: null });

test("a team player stuck in a rate-limit cooldown for its whole window is unavailable, though no call was given up and nothing was frozen (#5)", () => {
	const outages = outagesOf(manifest(900), [line("game-action", "move", 5, "ok")], [wait(10), wait(42), wait(106)]);
	const team = availabilityOf(outages, false);

	expect(team).toEqual({ window_s: 900, out_s: { rate_limit: 890, control: 0, client_gone: 0, model_error: 0 }, available_share: 0.011 });
	expect(statusOf({ optionsChanged: [], telemetryLost: false, offWorld: false, rateLimitedCalls: 0, agentOutcome: "finished", unresumed: false, availability: team, inputsApplied: 1 })).toBe(
		"unavailable",
	);
});

test("a run alone is frozen during its pauses: their time is paused, not lost, and a control outage counts as one once it is regained or lasts to the end", () => {
	const pauses: ReadonlyArray<PauseLine> = [
		wait(100),
		{ t: iso(160), kind: "rate-limit-resume", paused_ms: 60_000 },
		{ t: iso(300), kind: "control-lost", reason: "renewal late", session: "s", expires_at: null },
		{ t: iso(330), kind: "control-regained", paused_ms: 30_000 },
		{ t: iso(800), kind: "control-lost", reason: "renewal late", session: "s", expires_at: null },
	];

	const outages = outagesOf(manifest(900), [], pauses);

	expect(outages.control).toEqual([
		[START + 300_000, START + 330_000],
		[START + 800_000, START + 900_000],
	]);
	expect(frozenS(outages)).toBe(190);
	expect(availabilityOf(outages, true)).toEqual({ window_s: 900, out_s: { rate_limit: 0, control: 0, client_gone: 0, model_error: 0 }, available_share: 1 });
	expect(availabilityOf(outages, false).available_share).toBe(0.789);
});

test("a control outage ends at its control-give-up, and one still open at the end is control time but not an unresumed wait", async () => {
	const directory = await mkdtemp(join(tmpdir(), "availability-test-"));
	const file = join(directory, "rate-limits.jsonl");

	const pauses: ReadonlyArray<PauseLine> = [
		{ t: iso(300), kind: "control-lost", reason: "renewal late", session: "s", expires_at: null },
		{ t: iso(400), kind: "control-give-up", paused_ms: 100_000 },
		{ t: iso(800), kind: "control-lost", reason: "renewal late", session: "s", expires_at: null },
	];

	try {
		await Bun.write(file, pauses.map((pause) => `${JSON.stringify(pause)}\n`).join(""));
		const read = await Effect.runPromise(agentPauses(manifest(900), [line("game-action", "move", 5, "ok")], file).pipe(Effect.provide(BunServices.layer)));
		const availability = availabilityOf(read.outages, true);

		expect(read.outages.control).toEqual([
			[START + 300_000, START + 400_000],
			[START + 800_000, START + 900_000],
		]);
		expect(read.unresumed).toBe(false);
		expect(statusOf({ optionsChanged: [], telemetryLost: false, offWorld: false, rateLimitedCalls: 0, agentOutcome: "finished", unresumed: read.unresumed, availability, inputsApplied: 1 })).toBe(
			"ok",
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a client outage runs from the first ClientGone failure to the last before an answered request, and the post-run turn is outside the window", () => {
	const trace = [
		line("game-action", "move", 10, "ok"),
		line("game-action", "move", 20, "error", { error: "ClientGone" }, 21),
		line("event", "observe", 30, "refused", { code: "client-gone" }, 31),
		line("game-action", "aim", 44, "error", { error: "ClientGone" }, 45),
		line("observation", "observe", 50, "ok"),
		line("phase", "post-run", 600, "ok", {}, 700),
		line("game-action", "look", 650, "error", { error: "ClientGone" }),
	];

	const outages = outagesOf(manifest(700), trace, []);

	expect(outages.window).toEqual([START, START + 600_000]);
	expect(availabilityOf(outages, true).out_s.client_gone).toBe(25);
});

test("a game action the client refused as Busy for a moment (unready) counts as client outage, like ClientGone", () => {
	const trace = [
		line("game-action", "move", 10, "ok"),
		line("game-action", "move", 20, "error", { error: "Busy", reason: "unready" }, 21),
		line("game-action", "aim", 44, "error", { error: "Busy", reason: "unready" }, 45),
		line("game-action", "look", 46, "error", { error: "Busy", reason: "expired" }, 47),
		line("observation", "observe", 50, "ok"),
	];

	expect(availabilityOf(outagesOf(manifest(600), trace, []), true).out_s.client_gone).toBe(25);
});

const turn = (startS: number, endS: number, error?: string): TraceLine =>
	line("turn", "main", startS, error === undefined ? "ok" : "error", error === undefined ? { stopReason: "toolUse", error: null } : { stopReason: "error", error }, endS);

/** A burst of main turns refused at once, one every 60 ms from `fromS` to `toS`, as a model without image input refuses every call while an image is in its context (#280). */
const refused = (fromS: number, toS: number): ReadonlyArray<TraceLine> =>
	Array.from({ length: Math.round((toS - fromS) / 0.06) }, (_, index) => turn(fromS + index * 0.06, fromS + index * 0.06 + 0.05, '400 {"type":"error","error":{"type":"invalid_request_error"}}'));

test("a run whose model refused every call for stretches of it is unavailable: each stretch lasts from the first refused turn to the next answered one (#280)", () => {
	const trace = [
		...[1, 5, 9, 13].map((s) => turn(s, s + 3.5)),
		...refused(67, 93),
		turn(132, 136.5),
		turn(137, 183.9),
		...refused(184, 197),
		turn(240.8, 247.4),
		...refused(307, 316),
		turn(357.2, 362.7),
		line("game-action", "move", 20, "ok"),
	];

	const outages = outagesOf(manifest(600), trace, []);
	const alone = availabilityOf(outages, true);

	expect(outages.modelError).toEqual([
		[START + 67_000, START + 132_000],
		[START + 184_000, START + 240_800],
		[START + 307_000, START + 357_200],
	]);
	expect(alone).toEqual({ window_s: 600, out_s: { rate_limit: 0, control: 0, client_gone: 0, model_error: 172 }, available_share: 0.713 });
	expect(availabilityOf(outages, false)).toEqual(alone);
	expect(statusOf({ optionsChanged: [], telemetryLost: false, offWorld: false, rateLimitedCalls: 0, agentOutcome: "finished", unresumed: false, availability: alone, inputsApplied: 1 })).toBe(
		"unavailable",
	);
});

test("a model outage never answered again lasts to the end of play; aborted and rate-limited turns are not model outages", () => {
	const aborted = { ...turn(100, 101, "the model request was aborted"), attrs: { stopReason: "aborted", error: "the model request was aborted" } };
	const trace = [turn(1, 5), aborted, turn(102, 110, "429 rate_limit_error"), turn(120, 125), turn(500, 501, "fetch failed")];

	expect(outagesOf(manifest(600), trace, []).modelError).toEqual([[START + 500_000, START + 600_000]]);
});

test("validity is judged in one order: changed client options, then lost telemetry, then the world the player started in, then rate limits, then availability, then whether the agent played at all", () => {
	const available = { window_s: 900, out_s: { rate_limit: 0, control: 0, client_gone: 0, model_error: 0 }, available_share: 1 };
	const signals = { optionsChanged: [], telemetryLost: false, offWorld: false, rateLimitedCalls: 0, agentOutcome: "finished", unresumed: false, availability: available, inputsApplied: 40 };

	expect(statusOf(signals)).toBe("ok");
	expect(statusOf({ ...signals, inputsApplied: 0 })).toBe("no-play");
	expect(statusOf({ ...signals, availability: { ...available, available_share: 0.5 }, inputsApplied: 0 })).toBe("unavailable");
	expect(statusOf({ ...signals, unresumed: true, availability: { ...available, available_share: 0.5 } })).toBe("rate-limited");
	expect(statusOf({ ...signals, offWorld: true, unresumed: true })).toBe("off-world");
	expect(statusOf({ ...signals, telemetryLost: true, offWorld: true })).toBe("telemetry-lost");
	expect(statusOf({ ...signals, optionsChanged: ["guiScale"], offWorld: true })).toBe("options-changed");
	expect(statusOf({ optionsChanged: [], telemetryLost: false, offWorld: false, rateLimitedCalls: 0, agentOutcome: null, unresumed: false })).toBe("ok");
});

test("a bench player whose first tick is outside the task world started off it; one never seen, or a task without a world, is not judged (#255)", () => {
	const tick = (player: string, world: string) => JSON.stringify({ tick: 1, ms: START, player, type: "tick", world });
	const events = [JSON.stringify({ tick: 0, ms: START, player: null, type: "run_start" }), tick("lamo_c", "world"), tick("lamo_c", "bench_task"), tick("lamo", "bench_task")].join("\n");

	expect(startedOffWorld(events, "lamo_c", "bench_task")).toBe(true);
	expect(startedOffWorld(events, "lamo", "bench_task")).toBe(false);
	expect(startedOffWorld(events, "lamo_d", "bench_task")).toBe(false);
	expect(startedOffWorld(events, "lamo_c", undefined)).toBe(false);
});
