import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { Context, Effect, Layer, Option, Predicate, Schema } from "effect";
import { RESOURCES, resourceSamples } from "@lamo/liveeval/resource-record";
import { resultRow } from "@lamo/liveeval/run-files";
import { parseJson, ResultRow, RunRecord } from "@lamo/liveeval/run-record";
import { RecordUnreadable } from "@lamo/liveeval/run-records";
import { fieldOf } from "@lamo/core/json";
import { round } from "@lamo/core/python-numbers";
import { parseRecordedManifest, type RecordedManifest } from "../../../sandbox/src/records.ts";
import { type Evaluator, type Moment, type ResourcePoint, type Run, type RunSummary, Segment } from "../wire.ts";
import { joinBash, readBash } from "./bash-records.ts";
import { isoMs, readText, truthy } from "./python.ts";
import { isDirectory, isFile, jsonLines } from "./record-files.ts";
import { imagesIn, readSession } from "./session-records.ts";
import { readTrace } from "./trace-records.ts";
import { trackOf } from "./tracks.ts";

export class RunNotFound extends Schema.TaggedError<RunNotFound>()("RunNotFound", { run: Schema.String, reason: Schema.String }) {}

/** `result.json`, the evaluator's flat row, as `@lamo/liveeval/run-record` reads it. */
export type ResultRow = typeof ResultRow.Type;

const decodeResult = Schema.decodeUnknownOption(ResultRow);

const decodeRecord = Schema.decodeUnknownOption(RunRecord);

/** The row of a run the evaluator wrote no `result.json` for, a team's player, from its `run.json`; none for a failed run. */
const recordedRow = (evalDir: string): ResultRow | undefined => {
	const text = readText(join(evalDir, "run.json"));
	const record = text === undefined ? undefined : Option.getOrUndefined(decodeRecord(parseJson(text)));

	return record?.outcome === "scored" ? resultRow(record) : undefined;
};

/** A run's `result.json`, or the same row from its record; none when the evaluator wrote neither, or wrote a row from before the REPL was removed, which `ResultRow` does not read. */
export const readResult = (evalDir: string): ResultRow | undefined => {
	const text = readText(join(evalDir, "result.json"));

	return text === undefined ? recordedRow(evalDir) : Option.getOrUndefined(decodeResult(parseJson(text)));
};

const decodeSegment = Schema.decodeUnknownOption(Schema.Struct({ segment: Schema.optionalKey(Segment) }));

/** Where the run stands in a continued run, from the evaluator's `run.json`; none for a first segment, or when the evaluator wrote no record yet. */
export const readSegment = (evalDir: string): Segment | null => {
	const text = readText(join(evalDir, "run.json"));

	return text === undefined ? null : Option.match(decodeSegment(parseJson(text)), { onNone: () => null, onSome: ({ segment }) => segment ?? null });
};

const unreadable = (path: string, reason: string): RecordUnreadable => new RecordUnreadable({ path, reason });

/** The run's manifest, or why it is not a run the viewer reads: none, or one the sandbox's parser refuses (a REPL-era run names the tag that reads it). */
export const readManifest = (runDir: string): RecordedManifest | RunNotFound => {
	const run = runDir.split("/").at(-1) ?? runDir;
	const text = readText(join(runDir, "records", "manifest.json"));

	if (text === undefined) return new RunNotFound({ run, reason: "not found" });
	const parsed = parseRecordedManifest(text);

	return parsed.isOk() ? parsed.value : new RunNotFound({ run, reason: `run ${run}: ${parsed.error.message}` });
};

export const isManifest = (found: RecordedManifest | RunNotFound): found is RecordedManifest => !(found instanceof RunNotFound);

const PNG_BASE64 = "iVBORw0K";

const JPEG_BASE64 = "/9j/";

const imageTypes = new Map<string, string | undefined>();

/** The type of the image a blob holds, from its base64 text's start (the PNG or JPEG signature), or undefined for any other blob. Blobs are named by their content's hash, so the answer never changes. */
const imageTypeOf = (path: string): string | undefined => {
	if (imageTypes.has(path)) return imageTypes.get(path);
	const head = Buffer.alloc(PNG_BASE64.length);
	const fd = openSync(path, "r");
	const read = readSync(fd, head, 0, head.length, 0);
	closeSync(fd);
	const start = head.subarray(0, read).toString("latin1");
	const type = start === PNG_BASE64 ? "image/png" : start.startsWith(JPEG_BASE64) ? "image/jpeg" : undefined;
	imageTypes.set(path, type);

	return type;
};

/** Whether a blob is a PNG frame, as the broker writes each observation's. A JPEG blob is a model's copy of an image (`frame_format`), not a frame the broker observed. */
const isFrame = (path: string): boolean => imageTypeOf(path) === "image/png";

const ClientFrameLine = Schema.Struct({ at: Schema.Number, file: Schema.String });

const decodeClientFrame = Schema.decodeUnknownOption(Schema.fromJsonString(ClientFrameLine));

const mtimeMs = (path: string): number => Number(statSync(path, { bigint: true }).mtimeNs / 1_000_000n);

/** Every frame the broker observed, at the time its blob was last written: the broker writes one per observation, and a frame seen again moves later. */
const readFrames = (blobs: string): ReadonlyArray<Moment> => {
	if (!isDirectory(blobs)) return [];

	const found = readdirSync(blobs).flatMap((name) => {
		const path = join(blobs, name);

		return isFile(path) && isFrame(path) ? [{ at: mtimeMs(path), image: name }] : [];
	});

	return found.toSorted((a, b) => a.at - b.at || (a.image < b.image ? -1 : a.image > b.image ? 1 : 0)).map(({ at, image }): Moment => ({ kind: "frame", at, image }));
};

const readClientFrames = (dir: string): ReadonlyArray<Moment> =>
	jsonLines(join(dir, "index.jsonl"), (line) => {
		const parsed = Option.getOrUndefined(decodeClientFrame(line));

		if (parsed === undefined) throw unreadable(join(dir, "index.jsonl"), `not a client frame line: ${line.slice(0, 80)}`);

		return { kind: "client", at: parsed.at, image: parsed.file } satisfies Moment;
	});

/** When the run ended: its end time, or for an interrupted run the time `reconcile` settled it. */
const endedAt = (manifest: RecordedManifest): number | null => {
	const settled = fieldOf(fieldOf(manifest.outcome, "interrupted"), "reconciledAt");
	const ended = truthy(manifest.endedAt) ? manifest.endedAt : truthy(settled) ? settled : null;

	return Predicate.isString(ended) ? isoMs(ended) : null;
};

const setOf = (result: ResultRow | undefined, manifest: RecordedManifest): string | null => (result !== undefined && result.set !== "" ? result.set : manifest.set.player);

const frameSizeOf = (result: ResultRow | undefined) => (result !== undefined && result.mode === "agent" ? result.source_frame_size : null);

/** Milestone times are seconds of play from the run's start; a run paused for a model rate limit (`pausedS`) places later ones early. */
const evaluatorOf = (result: ResultRow | undefined, startedAt: number, evalDir: string): Evaluator | null => {
	if (result === undefined) return null;
	const milestones = Object.entries(result.milestones).map(([name, seconds]) => ({ name, at: startedAt + round(seconds * 1000, 0) }));

	return {
		task: result.task,
		set: result.set,
		end: result.end,
		done: result.done,
		timeToDoneS: result.time_to_done_s,
		runS: result.run_s,
		pausedS: result.paused_s,
		deaths: result.deaths,
		leftRegionS: result.left_region_s ?? null,
		milestones: milestones.toSorted((a, b) => a.at - b.at),
		region: result.region ?? null,
		track: trackOf(evalDir, result) ?? null,
	};
};

/** The evaluator's resource samples, as the timeline's resources lane draws them. */
export const readResources = (evalDir: string): ReadonlyArray<ResourcePoint> =>
	resourceSamples(readText(join(evalDir, RESOURCES)) ?? "").map((sample) => ({
		at: sample.at,
		client: sample.parts.client?.cpu ?? null,
		server: sample.parts.server?.cpu ?? null,
		busy: sample.host.busy,
		load: sample.host.cpus > 0 ? sample.host.load1 / sample.host.cpus : 0,
		fps: sample.frames?.fps ?? null,
		loopFps: sample.frames?.loop_fps ?? null,
		loopMsMax: sample.frames?.loop_ms_max ?? null,
		tickMs: sample.tick?.p99_ms ?? null,
	}));

export const summarize = (runDir: string, evalDir: string, manifest: RecordedManifest): RunSummary => {
	const result = readResult(evalDir);

	return {
		id: runDir.split("/").at(-1) ?? runDir,
		startedAt: isoMs(manifest.startedAt),
		status: manifest.status,
		task: result?.task ?? null,
		objective: manifest.objective,
		set: setOf(result, manifest),
		frameSize: frameSizeOf(result),
		done: result?.done ?? null,
		timeToDoneS: result?.time_to_done_s ?? null,
		end: result?.end ?? null,
		segment: readSegment(evalDir),
	};
};

export const readRun = (runDir: string, evalDir: string, manifest: RecordedManifest, nextSegment: string | null): Run => {
	const recordsDir = join(runDir, "records");
	const result = readResult(evalDir);
	const startedAt = isoMs(manifest.startedAt);
	const blobs = join(recordsDir, "blobs");
	const commands = readBash(join(recordsDir, "bash"), join(recordsDir, "workspace"), manifest.status !== "running");
	const bySpan = new Map(commands.map((command) => [command.span, command.id]));
	const traced = readTrace(join(runDir, "control", "trace.jsonl"), blobs);
	const executions = traced.executions.map((execution) => ({ ...execution, bash: bySpan.get(execution.claimedParent ?? "") ?? null }));
	const session = readSession(join(recordsDir, "session.sqlite"));

	const started = joinBash(
		session.flatMap((moment) => (moment.kind === "tool" ? [moment] : [])),
		commands,
	);

	const joined = session.map((moment) => (moment.kind === "tool" && started.has(moment) ? { ...moment, bash: started.get(moment) ?? 0 } : moment));
	const moments = [...joined, ...traced.moments, ...executions, ...commands, ...readFrames(blobs), ...readClientFrames(join(evalDir, "client-frames"))];
	const main = manifest.mainModel === null ? undefined : manifest.models[manifest.mainModel];

	return {
		id: runDir.split("/").at(-1) ?? runDir,
		startedAt,
		endedAt: endedAt(manifest),
		status: manifest.status,
		objective: manifest.objective,
		model: main?.model ?? null,
		set: setOf(result, manifest),
		frameSize: frameSizeOf(result),
		segment: readSegment(evalDir),
		nextSegment,
		evaluator: evaluatorOf(result, startedAt, evalDir),
		latency: traced.latency,
		resources: readResources(evalDir),
		moments: moments.toSorted((a, b) => a.at - b.at),
	};
};

const stamp = (path: string): string => {
	const stat = statSync(path, { bigint: true, throwIfNoEntry: false });

	return stat === undefined ? "-" : `${stat.mtimeNs}:${stat.size}`;
};

/** Changes whenever a file the run is read from changes, so a live run can be polled cheaply. */
export const version = (runDir: string, evalDir: string): string => {
	const paths = [
		...["manifest.json", "session.sqlite", "session.sqlite-wal", "bash", "blobs"].map((name) => join(runDir, "records", name)),
		join(runDir, "control", "trace.jsonl"),
		join(evalDir, "result.json"),
		join(evalDir, "run.json"),
		join(evalDir, "client-frames", "index.jsonl"),
		join(evalDir, "server.jsonl"),
		join(evalDir, RESOURCES),
	];

	return createHash("sha256").update(paths.map(stamp).join("|")).digest("hex").slice(0, 16);
};

export interface Image {
	readonly bytes: Uint8Array;
	readonly type: string;
}

/** An image the run's page names: a frame blob, or an image the model was shown that only the conversation holds (a file `read` showed). */
export const imageOf = (recordsDir: string, name: string): Image | undefined => {
	const path = join(recordsDir, "blobs", name);

	const type = isFile(path) ? imageTypeOf(path) : undefined;

	if (type !== undefined) return { bytes: Buffer.from(readFileSync(path).toString("latin1"), "base64"), type };
	const session = join(recordsDir, "session.sqlite");

	if (!isFile(session)) return undefined;
	const state = [session, `${session}-wal`].flatMap((file) => (existsSync(file) ? [String(statSync(file, { bigint: true }).mtimeNs)] : [])).join(",");
	const found = imagesIn(session, state).get(name);

	return found === undefined ? undefined : { bytes: Buffer.from(found.data, "base64"), type: found.mimeType };
};

export const clientFrameOf = (evalDir: string, name: string): Uint8Array | undefined => {
	const path = join(evalDir, "client-frames", name);

	return isFile(path) ? readFileSync(path) : undefined;
};

export interface Roots {
	readonly runs: string;
	readonly evals: string;
}

/** The runs under the roots, read only. A run is a directory with a manifest the sandbox's parser reads. */
export class RunRecords extends Context.Service<
	RunRecords,
	{
		readonly list: Effect.Effect<ReadonlyArray<RunSummary>, RecordUnreadable>;
		read(run: string): Effect.Effect<Run, RunNotFound | RecordUnreadable>;
		version(run: string): Effect.Effect<string, RunNotFound | RecordUnreadable>;
		image(run: string, name: string): Effect.Effect<Option.Option<Image>, RunNotFound | RecordUnreadable>;
		clientFrame(run: string, name: string): Effect.Effect<Option.Option<Uint8Array>, RunNotFound | RecordUnreadable>;
		readonly runIds: Effect.Effect<ReadonlyArray<{ readonly id: string; readonly startedAt: number }>, RecordUnreadable>;
		isRun(run: string): Effect.Effect<boolean>;
	}
>()("run-viewer/RunRecords") {
	static readonly layer = (roots: Roots): Layer.Layer<RunRecords> => Layer.succeed(RunRecords, RunRecords.of(recordsAt(roots)));
}

const reading = <A>(path: string, read: () => A): Effect.Effect<A, RecordUnreadable> =>
	Effect.try({ try: read, catch: (error) => (error instanceof RecordUnreadable ? error : unreadable(path, String(error))) });

const recordsAt = (roots: Roots): RunRecords["Service"] => {
	const dirs = (run: string) => ({ runDir: join(roots.runs, run), evalDir: join(roots.evals, run) });

	const manifestOf = (run: string): Effect.Effect<RecordedManifest, RunNotFound | RecordUnreadable> => {
		if (run === "." || run === ".." || run.includes("/") || run === "") return Effect.fail(new RunNotFound({ run, reason: "not found" }));

		return reading(join(roots.runs, run), () => readManifest(dirs(run).runDir)).pipe(Effect.flatMap((found) => (isManifest(found) ? Effect.succeed(found) : Effect.fail(found))));
	};

	const runIds = reading(roots.runs, () =>
		readdirSync(roots.runs).flatMap((name) => {
			const found = readManifest(join(roots.runs, name));

			return isManifest(found) ? [{ id: name, manifest: found }] : [];
		}),
	);

	return {
		list: runIds.pipe(
			Effect.flatMap((runs) => reading(roots.runs, () => runs.map(({ id, manifest }) => summarize(dirs(id).runDir, dirs(id).evalDir, manifest)))),
			Effect.map((runs) => runs.toSorted((a, b) => b.startedAt - a.startedAt)),
		),
		read: (run) =>
			manifestOf(run).pipe(
				Effect.flatMap((manifest) =>
					reading(dirs(run).runDir, () => {
						const segment = readSegment(dirs(run).evalDir);
						const next = `${segment?.first ?? run}-c${(segment?.index ?? 0) + 1}`;

						return readRun(dirs(run).runDir, dirs(run).evalDir, manifest, isManifest(readManifest(dirs(next).runDir)) ? next : null);
					}),
				),
			),
		version: (run) => manifestOf(run).pipe(Effect.flatMap(() => reading(dirs(run).runDir, () => version(dirs(run).runDir, dirs(run).evalDir)))),
		image: (run, name) => manifestOf(run).pipe(Effect.flatMap(() => reading(dirs(run).runDir, () => Option.fromUndefinedOr(imageOf(join(dirs(run).runDir, "records"), name))))),
		clientFrame: (run, name) => manifestOf(run).pipe(Effect.flatMap(() => reading(dirs(run).evalDir, () => Option.fromUndefinedOr(clientFrameOf(dirs(run).evalDir, name))))),
		runIds: runIds.pipe(Effect.map((runs) => runs.map(({ id, manifest }) => ({ id, startedAt: isoMs(manifest.startedAt) })))),
		isRun: (run) =>
			manifestOf(run).pipe(
				Effect.as(true),
				Effect.orElseSucceed(() => false),
			),
	};
};
