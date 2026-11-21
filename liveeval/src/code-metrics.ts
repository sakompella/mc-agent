import { join, sep } from "node:path";
import { Effect, FileSystem, Option, Predicate, Schema } from "effect";
import { contentLines } from "@lamo/core/lines";
import { round, sum } from "@lamo/core/python-numbers";
import { byCodePoint, splitLines } from "@lamo/core/python-text";
import { parseTraceLine, refusalKind, type TraceLine } from "../../sandbox/src/records.ts";
import type { CodeMetrics, Percentiles } from "./run-record.ts";
import { RecordUnreadable } from "./run-records.ts";

export const LONG_EXECUTION_S = 30;

const PROGRAM_SUFFIXES = [".ts", ".js"];

export const GAME_ACTIONS: ReadonlySet<string> = new Set(["move", "look", "aim", "interact", "gui.click", "say", "stop"]);

/** The prefix of the trace lines `mcsdk.bot` writes, one per step call (`mcsdk/src/bot.ts`). */
const BOT_PREFIX = "bot.";

const AI_CALLS: ReadonlySet<string> = new Set(["ai.generate", "ai.decide", "ai.fork"]);

type Interval = readonly [start: number, end: number];

const seconds = (stamp: string): number => Date.parse(stamp) / 1000;

const span = (line: TraceLine): Interval | undefined => (line.end === null ? undefined : [seconds(line.start), seconds(line.end)]);

const spans = (lines: ReadonlyArray<TraceLine>): ReadonlyArray<Interval> =>
	lines.flatMap((line) => {
		const interval = span(line);

		return interval === undefined ? [] : [interval];
	});

const byStartThenEnd = (left: Interval, right: Interval): number => left[0] - right[0] || left[1] - right[1];

const union = (intervals: ReadonlyArray<Interval>): ReadonlyArray<Interval> =>
	intervals.toSorted(byStartThenEnd).reduce<Array<[number, number]>>((merged, [start, end]) => {
		const last = merged.at(-1);

		if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
		else merged.push([start, end]);

		return merged;
	}, []);

const covered = (intervals: ReadonlyArray<Interval>, [from, to]: Interval): number => {
	const clipped = intervals.flatMap(([start, end]): Interval[] => {
		const [clippedStart, clippedEnd] = [Math.max(start, from), Math.min(end, to)];

		return clippedStart < clippedEnd ? [[clippedStart, clippedEnd]] : [];
	});

	return sum(union(clipped).map(([start, end]) => end - start));
};

const text = (value: TraceLine["attrs"][string] | undefined): string | undefined => (Predicate.isString(value) && value !== "" ? value : undefined);

const number = (value: TraceLine["attrs"][string] | undefined): number | undefined => (Predicate.isNumber(value) ? value : undefined);

const tally = (keys: Iterable<string>): Record<string, number> => {
	const counts = new Map<string, number>();

	for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);

	return Object.fromEntries([...counts].toSorted(([left], [right]) => byCodePoint(left, right)));
};

const plumbingError = (line: TraceLine): string | undefined => {
	if (line.kind === "game-action") return (line.status === "error" || line.status === "unknown") && "error" in line.attrs ? String(line.attrs["error"]) : undefined;

	if (line.kind !== "event" || line.status !== "refused") return undefined;
	const code = String(line.attrs["code"]);

	return GAME_ACTIONS.has(line.name) || (line.name === "request" && code === "bad-request") ? refusalKind(code) : undefined;
};

/** How the program of an `execution` line ended, as `programs_ended` names it. `bash` is the bash command line of the execution's claimed parent and `last` whether the execution is the last of that command's: the command's end says only how the program it ended with ended. */
const endOf = (line: TraceLine, bash: TraceLine | undefined, last: boolean): string => {
	const endedBy = text(line.attrs["endedBy"]);

	if (line.status === "interrupted") return "interrupted";

	if (endedBy === "run-end") return "run-ended";

	if (endedBy === "refusal-limit") return endedBy;

	if (bash === undefined || !last) return "unknown";
	const status = text(bash.attrs["status"]);
	const code = number(bash.attrs["exitCode"]);

	if (status !== "exited" || code === undefined) return status ?? "unknown";

	return code > 128 && code <= 192 ? `signal ${code - 128}` : `exit ${code}`;
};

/** Nearest-rank percentiles of a nonempty list. */
const percentiles = (samples: ReadonlyArray<number>): Percentiles => {
	const ordered = samples.toSorted((left, right) => left - right);
	const rank = (p: number) => round(ordered[Math.ceil((p / 100) * ordered.length) - 1] ?? Number.NaN, 1);

	return { count: ordered.length, p50: rank(50), p90: rank(90), p99: rank(99) };
};

const Stamps = Schema.Struct({
	bridgeSentAt: Schema.NullOr(Schema.Number),
	modReceivedAt: Schema.NullOr(Schema.Number),
	appliedAt: Schema.NullOr(Schema.Number),
	firstFrame: Schema.NullOr(Schema.Struct({ frame: Schema.String, at: Schema.Number })),
	fps: Schema.NullOr(Schema.Number),
	tickIntervalMs: Schema.NullOr(Schema.Number),
});

const stampsOf = Schema.decodeUnknownOption(Stamps);

const between = (start: number | null | undefined, end: number | null | undefined): number | undefined =>
	start === null || start === undefined || end === null || end === undefined ? undefined : end - start;

/** A click, key or turn, answered when applied; a hold is answered when it ends. */
const isPulse = (line: TraceLine): boolean => {
	const input = line.attrs["input"];

	return !("durationMs" in line.attrs) && !(Predicate.isReadonlyObject(input) && "durationMs" in input);
};

/** Per stage, the percentiles of each game action and observation, from the timestamps the broker puts in its trace line (`docs/LOGS.md`, "Latency"). */
export const latency = (played: ReadonlyArray<TraceLine>): Record<string, Percentiles> => {
	const samples = new Map<string, number[]>();

	for (const line of played) {
		const start = Date.parse(line.start);
		const end = line.end === null ? undefined : Date.parse(line.end);
		const sent = number(line.attrs["sentAt"]) ?? start;
		const stamps = line.kind === "game-action" ? Option.getOrNull(stampsOf(line.attrs["latency"])) : null;
		const frame = stamps?.firstFrame?.at;

		const stages: ReadonlyArray<readonly [string, number | null | undefined]> =
			line.kind === "observation"
				? [
						["observe", between(sent, end)],
						["frame_age", between(number(line.attrs["frameCapturedAt"]), end)],
					]
				: stamps === null
					? []
					: [
							["sdk_to_broker", between(sent, start)],
							["broker_to_bridge", between(start, stamps.bridgeSentAt)],
							["bridge_to_mod", between(stamps.bridgeSentAt, stamps.modReceivedAt)],
							["mod_to_tick", between(stamps.modReceivedAt, stamps.appliedAt)],
							["tick_to_answer", isPulse(line) ? between(stamps.appliedAt, end) : undefined],
							["tick_to_frame", between(stamps.appliedAt, frame)],
							["action_to_frame", between(sent, frame)],
							["fps", stamps.fps],
							["tick_interval", stamps.tickIntervalMs],
						];

		for (const [stage, value] of stages) if (value !== undefined && value !== null) samples.set(stage, [...(samples.get(stage) ?? []), value]);
	}

	return Object.fromEntries([...samples].toSorted(([left], [right]) => byCodePoint(left, right)).map(([stage, values]) => [stage, percentiles(values)]));
};

/** The provider's own queue time of a call, from its span's `providerTiming` attribute, when the provider gave one. */
const queueMs = (timing: TraceLine["attrs"][string] | undefined): number | undefined => (Predicate.isObject(timing) && !Array.isArray(timing) ? number(timing["queueMs"]) : undefined);

/** The latency of the main model's turns and of AI calls from code, each over the lines of `played` that have one, in milliseconds (`docs/LIVE_TESTS.md`, "Code metrics"). A stage with no samples is left out. */
const modelLatency = (played: ReadonlyArray<TraceLine>): Record<string, Percentiles> => {
	const stages: ReadonlyArray<readonly [string, ReadonlyArray<TraceLine>]> = [
		["main_turn", played.filter((line) => line.kind === "turn" && line.name === "main")],
		["ai_call", played.filter((line) => line.kind === "model-call" && AI_CALLS.has(line.name))],
	];

	return Object.fromEntries(
		stages.flatMap(([stage, lines]) => {
			const samples = lines.flatMap((line) => number(line.attrs["latencyMs"]) ?? []);
			const queued = lines.flatMap((line) => queueMs(line.attrs["providerTiming"]) ?? []);

			return [...(samples.length === 0 ? [] : [[stage, percentiles(samples)] as const]), ...(queued.length === 0 ? [] : [[`${stage}_queue`, percentiles(queued)] as const])];
		}),
	);
};

/** The share of the played window each kind of activity covered, a share of the window's length: the main model's turns, bash commands, compaction summaries and game actions. They overlap (a command runs while the model is in a turn), so the shares do not sum to 1. */
const timeShare = (played: ReadonlyArray<TraceLine>, window: Interval): Record<string, number> => {
	const length = window[1] - window[0];

	const activities: ReadonlyArray<readonly [string, (line: TraceLine) => boolean]> = [
		["main_turn", (line) => line.kind === "turn" && line.name === "main"],
		["bash", (line) => line.kind === "bash"],
		["compaction", (line) => line.kind === "compaction"],
		["game_action", (line) => line.kind === "game-action"],
	];

	return Object.fromEntries(activities.map(([name, is]) => [name, length <= 0 ? 0 : round(covered(spans(played.filter(is)), window) / length, 3)]));
};

/**
 * What the agent's code did, from the run's trace lines in the order written and the lines of the programs left in its workspace (null when none was saved).
 * The played window runs from the first line to the post-run phase, or the last end without one; everything but `papercuts` leaves out what started after it.
 */
export const codeMetrics = (trace: ReadonlyArray<TraceLine>, linesLeft: number | null): CodeMetrics => {
	const t0 = trace.length === 0 ? 0 : trace.reduce((first, line) => Math.min(first, seconds(line.start)), Infinity);
	const postRunLine = trace.find((line) => line.kind === "phase" && line.name === "post-run");
	const postRun = postRunLine === undefined ? undefined : seconds(postRunLine.start);
	const ends = spans(trace);
	const window: Interval = [t0, postRun ?? (ends.length === 0 ? t0 : ends.reduce((last, [, end]) => Math.max(last, end), -Infinity))];
	const cutoff = postRun ?? Infinity;
	const played = trace.filter((line) => seconds(line.start) < cutoff);
	const ofKind = (kind: TraceLine["kind"]) => played.filter((line) => line.kind === kind);
	const executions = ofKind("execution").toSorted((left, right) => byCodePoint(left.start, right.start));
	const sources = executions.flatMap((line) => text(line.attrs["source"]) ?? []);
	const ranAt = new Map<string, string[]>();
	let firstRevision: number | undefined;

	for (const line of executions) {
		const path = text(line.attrs["program"]);
		const source = text(line.attrs["source"]);

		if (path === undefined || source === undefined) continue;
		const before = ranAt.get(path) ?? [];

		if (before.length > 0 && before.at(-1) !== source && firstRevision === undefined) firstRevision = seconds(line.start) - t0;
		before.push(source);
		ranAt.set(path, before);
	}

	const actions = ofKind("game-action");

	const lifetime = new Map(
		executions.flatMap((line) => {
			const interval = span(line);

			return interval === undefined ? [] : [[line.execution, interval[1] - interval[0]] as const];
		}),
	);

	const longActions = actions.filter((line) => (lifetime.get(line.execution) ?? 0) > LONG_EXECUTION_S).length;
	const intervalsOf = (kind: TraceLine["kind"]) => spans(ofKind(kind));
	const busy = [...intervalsOf("execution"), ...intervalsOf("turn"), ...intervalsOf("bash")];

	const plumbing = new Set(
		played.flatMap((line) => {
			const kind = plumbingError(line);

			return kind === undefined ? [] : [JSON.stringify([line.execution, kind])];
		}),
	);

	const bashSpans = new Map(ofKind("bash").map((line) => [line.span, line]));
	const lastOf = new Map(executions.flatMap((line) => (line.parent === null ? [] : [[line.parent, line.span] as const])));

	const programsEnded = tally(executions.map((line) => endOf(line, bashSpans.get(line.parent ?? ""), lastOf.get(line.parent ?? "") === line.span)));
	const distinct = new Set(sources).size;
	const firstAction = actions[0];

	return {
		executions: executions.length,
		distinct_programs: distinct,
		reruns: sources.length - distinct,
		revisions: Object.fromEntries([...ranAt].toSorted(([left], [right]) => byCodePoint(left, right)).map(([path, ran]) => [path, new Set(ran).size])),
		lines_left: linesLeft,
		game_requests: actions.length,
		long_run_share: actions.length === 0 ? null : round(longActions / actions.length, 3),
		program_s: round(covered(intervalsOf("execution"), window), 3),
		turn_s: round(covered(intervalsOf("turn"), window), 3),
		idle_s: round(window[1] - window[0] - covered(busy, window), 3),
		main_turn_s: round(covered(spans(played.filter((line) => line.kind === "turn" && line.name === "main")), window), 3),
		ai_call_s: round(covered(spans(ofKind("model-call").filter((line) => AI_CALLS.has(line.name))), window), 3),
		time_share: timeShare(played, window),
		programs_ended: programsEnded,
		plumbing_errors: tally([...plumbing].map((key) => String(JSON.parse(key)[1]))),
		ai_calls: tally(ofKind("model-call").flatMap((line) => (AI_CALLS.has(line.name) ? [line.name] : []))),
		bot_calls: tally(ofKind("log").flatMap((line) => (line.name.startsWith(BOT_PREFIX) ? [line.name.slice(BOT_PREFIX.length)] : []))),
		first_input_s: firstAction === undefined ? null : round(seconds(firstAction.start) - t0, 3),
		first_revision_s: firstRevision === undefined ? null : round(firstRevision, 3),
		papercuts: {
			play: played.filter((line) => line.kind === "papercut").length,
			post_run: trace.filter((line) => line.kind === "papercut" && seconds(line.start) >= cutoff).length,
		},
		latency: latency(played),
		model_latency: modelLatency(played),
	};
};

const isProgram = (relative: string): boolean => PROGRAM_SUFFIXES.some((suffix) => relative.endsWith(suffix)) && !relative.split(sep).some((part) => part.startsWith(".") || part === "node_modules");

/** The lines of the programs (`.ts`, `.js`) left in `workspace`, outside hidden directories and `node_modules`; null when it was not saved. */
export const linesLeft = (workspace: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const info = yield* fs.stat(workspace).pipe(Effect.option);

		if (Option.isNone(info) || info.value.type !== "Directory") return null;
		const entries = yield* fs.readDirectory(workspace, { recursive: true });

		const programs = yield* Effect.filter(entries.filter(isProgram), (relative) =>
			fs.stat(join(workspace, relative)).pipe(
				Effect.map((found) => found.type === "File"),
				Effect.orElseSucceed(() => false),
			),
		);

		const decoder = new TextDecoder();
		const counts = yield* Effect.forEach(programs, (relative) => fs.readFile(join(workspace, relative)).pipe(Effect.map((bytes) => splitLines(decoder.decode(bytes)).length)));

		return counts.reduce((total, count) => total + count, 0);
	}).pipe(Effect.mapError((error) => new RecordUnreadable({ path: workspace, reason: error.message })));

/** The trace of a run, or no lines when it has none. A line that is not a trace line, as a live run's half-written last line, makes it unreadable. */
export const readTrace = (path: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		if (!(yield* fs.exists(path))) return [];
		const content = yield* fs.readFileString(path);

		return yield* Effect.forEach(contentLines(content), (line, index) => {
			const parsed = parseTraceLine(line);

			return parsed.isOk() ? Effect.succeed(parsed.value) : Effect.fail(new RecordUnreadable({ path, reason: `line ${index + 1}: ${parsed.error.message}` }));
		});
	}).pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(new RecordUnreadable({ path, reason: error.message }))));

/** The code metrics of the agent's run directory: its trace and the workspace it saved at the end. */
export const agentRunMetrics = (agentRunDir: string) =>
	Effect.all([readTrace(join(agentRunDir, "control", "trace.jsonl")), linesLeft(join(agentRunDir, "records", "workspace"))]).pipe(Effect.map(([trace, lines]) => codeMetrics(trace, lines)));
