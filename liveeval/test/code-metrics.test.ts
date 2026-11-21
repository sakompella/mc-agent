import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import type { TraceLine } from "../../sandbox/src/records.ts";
import { agentRunMetrics, codeMetrics, linesLeft } from "../src/code-metrics.ts";
import { RecordUnreadable } from "../src/run-records.ts";
import { temporary } from "./fixtures.ts";

const stamp = (seconds: number): string => new Date(Date.UTC(2026, 9, 26, 5) + Math.round(seconds * 1000)).toISOString();

const line = (
	kind: TraceLine["kind"],
	name: string,
	start: number,
	end: number = start,
	status: TraceLine["status"] = "ok",
	execution: string | null = null,
	attrs: TraceLine["attrs"] = {},
): TraceLine => ({
	run: "x",
	execution,
	span: `s${start}`,
	parent: null,
	kind,
	name,
	start: stamp(start),
	end: stamp(end),
	status,
	attrs,
});

const execution = (id: string, start: number, end: number, program: string, source: string): TraceLine =>
	line("execution", "execution", start, end, "ok", id, { program, source, socket: "main", fork: null });

const action = (id: string, at: number, status: TraceLine["status"] = "ok", attrs: TraceLine["attrs"] = {}): TraceLine => line("game-action", "move", at, at + 0.1, status, id, attrs);

const refusal = (id: string, name: string, at: number, code: string): TraceLine => line("event", name, at, at, "refused", id, { code });

test("a rerun is a source run again, and a revision a new source at a path", () => {
	const got = codeMetrics(
		[
			execution("a", 1, 2, "/work/walk.ts", "h1"),
			execution("b", 3, 4, "/work/walk.ts", "h1"),
			execution("c", 5, 6, "/work/walk.ts", "h2"),
			execution("d", 7, 8, "/work/look.ts", "h3"),
			execution("e", 9, 10, "/work/look.ts", "h2"),
		],
		null,
	);

	expect([got.executions, got.distinct_programs, got.reruns, got.revisions, got.first_revision_s]).toEqual([5, 3, 2, { "/work/look.ts": 2, "/work/walk.ts": 2 }, 4]);
});

test("game requests say how many came from executions that lived over thirty seconds", () => {
	const got = codeMetrics(
		[execution("long", 0, 40, "/work/loop.ts", "h1"), execution("short", 50, 52, "/work/once.ts", "h2"), action("long", 5), action("long", 6), action("long", 7), action("short", 51)],
		null,
	);

	expect([got.game_requests, got.long_run_share, got.first_input_s]).toEqual([4, 0.75, 5]);
	expect(codeMetrics([execution("a", 0, 5, "/work/a.ts", "h1")], null).long_run_share).toBeNull();
});

test("time is split between programs, the main model and idle, without counting overlap twice", () => {
	const got = codeMetrics(
		[line("turn", "main", 0, 10), execution("a", 5, 15, "/work/a.ts", "h1"), execution("b", 10, 20, "/work/b.ts", "h2"), line("bash", "bash", 30, 35), line("event", "end", 100)],
		null,
	);

	expect([got.turn_s, got.program_s, got.idle_s]).toEqual([10, 15, 75]);
});

test("what starts after the post-run phase is left out, but its papercuts count apart", () => {
	const got = codeMetrics(
		[
			line("papercut", "papercut", 5),
			execution("a", 10, 20, "/work/a.ts", "h1"),
			line("phase", "post-run", 30, 60),
			execution("b", 40, 50, "/work/b.ts", "h2"),
			action("b", 41),
			line("papercut", "papercut", 45),
			line("papercut", "papercut", 46),
		],
		null,
	);

	expect([got.executions, got.game_requests, got.papercuts, got.program_s]).toEqual([1, 0, { play: 1, post_run: 2 }, 10]);
});

test("plumbing errors count the executions that met each kind once, whoever answered", () => {
	const got = codeMetrics(
		[
			action("a", 1, "error", { error: "NoControl" }),
			action("a", 2, "error", { error: "NoControl" }),
			refusal("a", "gui.click", 3, "no-control"),
			refusal("b", "request", 4, "bad-request"),
			refusal("c", "request", 5, "bad-request"),
			refusal("c", "request", 6, "bad-json"),
			action("b", 7, "unknown", { error: "ApplicationUnknown" }),
			action("b", 8),
			refusal("d", "say", 9, "read-off"),
		],
		null,
	);

	expect(got.plumbing_errors).toEqual({ ApplicationUnknown: 1, BadArgument: 2, NoControl: 1, ReadOff: 1 });
	expect(Object.keys(got.plumbing_errors)).toEqual(["ApplicationUnknown", "BadArgument", "NoControl", "ReadOff"]);
});

test("the main model's turns and AI calls from code are timed, in play, and a stage with no sample is left out", () => {
	const turn = (name: string, start: number, end: number, latencyMs: number | null): TraceLine => ({ ...line("turn", name, start, end, "ok", null, { latencyMs }), span: `t${start}` });
	const call = (name: string, start: number, end: number, latencyMs: number | null): TraceLine => ({ ...line("model-call", name, start, end, "ok", null, { latencyMs }), span: `c${start}` });

	const got = codeMetrics(
		[
			turn("main", 0, 2, 2000),
			turn("main", 10, 14, 4000),
			turn("fork", 11, 20, 9000),
			call("ai.generate", 5, 6, 1000),
			call("ai.generate", 5.5, 7, 1500),
			call("ai.decide", 30, 30, null),
			line("phase", "post-run", 40),
			turn("main", 41, 45, 4000),
		],
		null,
	);

	expect(got.model_latency).toEqual({ main_turn: { count: 2, p50: 2000, p90: 4000, p99: 4000 }, ai_call: { count: 2, p50: 1000, p90: 1500, p99: 1500 } });
	expect([got.main_turn_s, got.ai_call_s]).toEqual([6, 2]);
	expect(codeMetrics([], null).model_latency).toEqual({});
});

test("the provider's queue time of main turns is reported beside their latency, from the turns that carry it", () => {
	const turn = (start: number, queueMs: number | null): TraceLine => ({
		...line("turn", "main", start, start + 1, "ok", null, { latencyMs: 1000, providerTiming: queueMs === null ? null : { queueMs, promptMs: 1, completionMs: 1 } }),
		span: `t${start}`,
	});

	const got = codeMetrics([turn(0, 30_000), turn(2, 10_000), turn(4, null)], null);

	expect(got.model_latency).toEqual({ main_turn: { count: 3, p50: 1000, p90: 1000, p99: 1000 }, main_turn_queue: { count: 2, p50: 10_000, p90: 30_000, p99: 30_000 } });
});

test("time shares are the share of the played window each kind of activity covered, overlaps counted once within a kind", () => {
	const got = codeMetrics(
		[
			line("turn", "main", 0, 4),
			line("turn", "main", 3, 6),
			line("turn", "fork", 7, 9),
			line("bash", "bash", 2, 4),
			line("compaction", "summary", 6, 8),
			line("game-action", "move", 8, 10),
			line("phase", "post-run", 20),
		],
		null,
	);

	expect(got.time_share).toEqual({ main_turn: 0.3, bash: 0.1, compaction: 0.1, game_action: 0.1 });
	expect(codeMetrics([], null).time_share).toEqual({ main_turn: 0, bash: 0, compaction: 0, game_action: 0 });
});

test("programs are counted by how they ended: the broker's reason, else the exit of the bash command whose last program they were", () => {
	const ran = (id: string, start: number, parent: string | null, attrs: TraceLine["attrs"]): TraceLine => ({
		...execution(id, start, start + 1, "/work/p.ts", id),
		parent,
		attrs: { ...attrs, socket: "main", fork: null },
	});

	const bash = (span: string, start: number, status: string, exitCode: number | null): TraceLine => ({ ...line("bash", "bash", start, start + 5, "ok", null, { status, exitCode }), span });

	const got = codeMetrics(
		[
			ran("a", 1, "b1", { endedBy: "hung-up" }),
			ran("b", 2, "b1", { endedBy: "hung-up" }),
			bash("b1", 0, "exited", 0),
			ran("c", 10, "b2", { endedBy: "hung-up" }),
			bash("b2", 9, "exited", 137),
			ran("d", 20, "b3", { endedBy: "hung-up" }),
			bash("b3", 19, "exited", 2),
			ran("e", 30, "b4", { endedBy: "hung-up" }),
			bash("b4", 29, "timed-out", null),
			ran("f", 40, "b5", { endedBy: "run-end" }),
			bash("b5", 39, "run-ended", null),
			ran("g", 50, "b6", { endedBy: "refusal-limit" }),
			ran("h", 60, null, { endedBy: "hung-up" }),
			ran("i", 70, "b7", {}),
			{ ...ran("j", 80, "b8", {}), status: "interrupted" },
		],
		null,
	);

	expect(got.programs_ended).toEqual({ "exit 0": 1, "exit 2": 1, interrupted: 1, "refusal-limit": 1, "run-ended": 1, "signal 9": 1, "timed-out": 1, unknown: 3 });
});

test("AI calls are counted by kind, and an empty trace is all zero", () => {
	expect(codeMetrics([line("model-call", "ai.generate", 5), line("model-call", "ai.generate", 6), line("model-call", "ai.fork", 7), line("model-call", "main", 8)], null).ai_calls).toEqual({
		"ai.fork": 1,
		"ai.generate": 2,
	});
	const empty = codeMetrics([], null);
	expect([empty.executions, empty.program_s, empty.turn_s, empty.idle_s, empty.revisions]).toEqual([0, 0, 0, 0, {}]);
});

test("bot calls are counted by step, refused ones too, and a program's own log lines are not", () => {
	const log = (name: string, at: number, attrs: TraceLine["attrs"] = {}) => line("log", name, at, at, "ok", "e1", { level: "info", ...attrs });

	const got = codeMetrics([log("bot.mine", 1, { endedBy: "until" }), log("bot.mine", 2, { refused: "NoTarget" }), log("bot.craft", 3, { endedBy: "done" }), log("found-tree", 4)], null);

	expect(got.bot_calls).toEqual({ craft: 1, mine: 2 });
});

test("lines left count the programs in the workspace and not its hidden or other files, and are unknown when none was saved", async () => {
	const [workspace, remove] = temporary();

	try {
		mkdirSync(join(workspace, "skills"));
		mkdirSync(join(workspace, ".bash"));
		mkdirSync(join(workspace, "node_modules"));
		writeFileSync(join(workspace, "walk.ts"), "a\nb\nc\n");
		writeFileSync(join(workspace, "skills", "look.js"), "one\r\ntwo");
		writeFileSync(join(workspace, ".bash", "1.ts"), "hidden\n");
		writeFileSync(join(workspace, "node_modules", "dep.js"), "dependency\n");
		writeFileSync(join(workspace, "notes.md"), "not a program\n");
		const run = (path: string) => Effect.runPromise(linesLeft(path).pipe(Effect.provide(BunServices.layer)));
		expect([await run(workspace), await run(join(workspace, "missing"))]).toEqual([5, null]);
	} finally {
		remove();
	}
});

test("a program's lines are counted as Python's splitlines counts them", async () => {
	const [workspace, remove] = temporary();

	const counts: ReadonlyArray<readonly [string, number]> = [
		["", 0],
		["a", 1],
		["a\n", 1],
		["\n\n", 2],
		["a\r\nb", 2],
		["a\rb\n", 2],
		["é\x1c😀\u2028", 2],
		["\x1d\x1e\x85\u2029", 4],
		["a\v\fb\t", 3],
	];

	try {
		const directories = counts.map(([text], index) => {
			const directory = join(workspace, String(index));
			mkdirSync(directory);
			writeFileSync(join(directory, "a.ts"), text);

			return directory;
		});

		const counted = await Effect.runPromise(Effect.forEach(directories, linesLeft).pipe(Effect.provide(BunServices.layer)));
		expect(counted).toEqual(counts.map(([, count]) => count));
	} finally {
		remove();
	}
});

test("a run's metrics come from its trace and saved workspace, and a line that is not a trace line makes it unreadable", async () => {
	const [agentRun, remove] = temporary();

	try {
		mkdirSync(join(agentRun, "control"));
		mkdirSync(join(agentRun, "records", "workspace"), { recursive: true });
		writeFileSync(join(agentRun, "records", "workspace", "a.ts"), "x\n");
		const trace = [execution("a", 1, 2, "/work/a.ts", "h1"), action("a", 1.5)].map((each) => JSON.stringify(each)).join("\n");
		writeFileSync(join(agentRun, "control", "trace.jsonl"), `${trace}\n`);
		const read = await Effect.runPromise(agentRunMetrics(agentRun).pipe(Effect.provide(BunServices.layer)));
		expect([read.executions, read.lines_left, read.first_input_s]).toEqual([1, 1, 0.5]);
		writeFileSync(join(agentRun, "control", "trace.jsonl"), `${trace}\n{"run": "x", "kin`);
		const broken = await Effect.runPromise(agentRunMetrics(agentRun).pipe(Effect.flip, Effect.provide(BunServices.layer)));
		expect(broken).toBeInstanceOf(RecordUnreadable);
	} finally {
		remove();
	}
});

test("latency is each stage of the stamped actions and observations, at nearest rank", () => {
	const ms = (seconds: number) => Date.parse(stamp(seconds));

	const stamped = (name: string, at: number, end: number, [sent, bridge, mod, applied, frame]: readonly [number, number, number, number, number], attrs: TraceLine["attrs"]) =>
		line("game-action", name, at, end, "ok", "a", {
			...attrs,
			sentAt: ms(at) + sent,
			latency: { bridgeSentAt: ms(at) + bridge, modReceivedAt: ms(at) + mod, appliedAt: ms(at) + applied, firstFrame: { frame: "boot:7", at: ms(at) + frame }, fps: 60, tickIntervalMs: 50 },
		});

	const got =
		codeMetrics(
			[
				stamped("look", 1, 1.03, [-2, 1, 3, 20, 40], { input: { yaw: 5, pitch: 0 } }),
				stamped("move", 2, 3, [-1, 2, 5, 30, 60], { forward: 1, strafe: 0, durationMs: 1000 }),
				line("observation", "observe", 4, 4.012, "ok", "a", { sentAt: ms(4) - 1, frameCapturedAt: ms(4) - 10 }),
				action("a", 5),
			],
			null,
		).latency ?? {};

	expect(got["sdk_to_broker"]).toEqual({ count: 2, p50: 1, p90: 2, p99: 2 });
	expect(got["mod_to_tick"]).toEqual({ count: 2, p50: 17, p90: 25, p99: 25 });
	expect(got["tick_to_answer"]).toEqual({ count: 1, p50: 10, p90: 10, p99: 10 });
	expect([got["tick_to_frame"]?.p50, got["action_to_frame"]?.p90, got["observe"]?.p50, got["frame_age"]?.p50, got["fps"]?.p50, got["tick_interval"]?.count]).toEqual([20, 61, 13, 22, 60, 2]);
});
