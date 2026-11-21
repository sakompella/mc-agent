import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { Context, Effect, Layer, Option, Predicate, Schema } from "effect";
import { latency } from "@lamo/liveeval/code-metrics";
import { RESOURCES, resourceSamples } from "@lamo/liveeval/resource-record";
import { parseJson, ResultRow } from "@lamo/liveeval/run-record";
import { RecordUnreadable } from "@lamo/liveeval/run-records";
import { fieldOf, isFields, type Json } from "@lamo/core/json";
import { contentLines } from "@lamo/core/lines";
import { round } from "@lamo/core/python-numbers";
import { pythonSlice, pythonStr, pythonStrip } from "@lamo/core/python-text";
import {
	type BashStatus,
	type EntryRecord,
	type ImageContent,
	type Message,
	messageText,
	parseRecordedBashRecord,
	parseRecordedManifest,
	parseTraceLine,
	type RecordedBashRecord,
	type RecordedManifest,
	type ToolResultMessage,
} from "../../../sandbox/src/records.ts";
import { type Evaluator, type Moment, type ResourcePoint, type Run, type RunSummary, Segment, type ToolMoment } from "../wire.ts";
import { isoMs, readText, truthy } from "./python.ts";
import { trackOf } from "./tracks.ts";

export class RunNotFound extends Schema.TaggedError<RunNotFound>()("RunNotFound", { run: Schema.String, reason: Schema.String }) {}

/** `result.json`, the evaluator's flat row, as `@lamo/liveeval/run-record` reads it. */
export type ResultRow = typeof ResultRow.Type;

const decodeResult = Schema.decodeUnknownOption(ResultRow);

/** A run's `result.json`; none when the evaluator wrote none, or wrote a row from before the REPL was removed, which `ResultRow` does not read. */
export const readResult = (evalDir: string): ResultRow | undefined => {
	const text = readText(join(evalDir, "result.json"));

	return text === undefined ? undefined : Option.getOrUndefined(decodeResult(parseJson(text)));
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

const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

const isDirectory = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** The lines of a JSON-lines file, none when it is missing; a line the parser refuses, like the half line a live writer leaves, is skipped. */
const jsonLines = <T>(path: string, parse: (line: string) => T | undefined): ReadonlyArray<T> =>
	contentLines(readText(path) ?? "").flatMap((line) => {
		const parsed = parse(line);

		return parsed === undefined ? [] : [parsed];
	});

const ClientFrameLine = Schema.Struct({ at: Schema.Number, file: Schema.String });

const decodeClientFrame = Schema.decodeUnknownOption(Schema.fromJsonString(ClientFrameLine));

export const blobName = (base64: string): string => createHash("sha256").update(base64).digest("hex");

const textOr = (value: Json | undefined): string | null => (Predicate.isString(value) ? value : null);

const numberOr = (value: Json | undefined): number | null => (Predicate.isNumber(value) ? value : null);

const jsonOr = (value: Json | undefined, fallback: Json): Json => value ?? fallback;

const orZero = (value: Json | undefined): number => (Predicate.isNumber(value) && value !== 0 ? value : 0);

const imageLook = (at: number, image: ImageContent, via: string, label: string, call: string): Moment => ({ kind: "look", at, image: blobName(image.data), via, label, call });

const BATCH_HEADER = /^\[(\d+)\] (\S+)( \(error\))?\n\n?$/;

type ResultPart = ToolResultMessage["content"][number];

interface Call {
	readonly id: string;
	readonly name: string;
	readonly arguments: { readonly [key: string]: Json };
	readonly at: number;
}

/** The calls a `parallel` call made, in call order, each with its arguments and the part of the result that is its own. */
const batchMoments = (call: Call, content: ReadonlyArray<ResultPart>, end: number): ReadonlyArray<Moment> => {
	const uses = call.arguments["tool_uses"];
	const parts = new Map<number, { readonly ok: boolean; readonly own: Array<ResultPart> }>();
	let current: Array<ResultPart> | undefined;

	for (const part of content) {
		const header = part.type === "text" ? BATCH_HEADER.exec(part.text) : null;

		if (header !== null) {
			current = [];
			parts.set(Number(header[1]), { ok: header[3] === undefined, own: current });
		} else if (current !== undefined) {
			current.push(part);
		}
	}

	return (Array.isArray(uses) ? uses : []).flatMap((use: Json, index): ReadonlyArray<Moment> => {
		const { ok, own } = parts.get(index) ?? { ok: false, own: [] };
		const isUse = isFields(use);
		const name = isUse ? pythonStr(fieldOf(use, "recipient_name") ?? "?") : "?";
		const args = isUse && fieldOf(use, "parameters") ? (fieldOf(use, "parameters") ?? {}) : {};
		const nested = `${call.id}.${index}`;
		const tool: ToolMoment = { kind: "tool", id: nested, at: call.at, end, name, args, ok, result: messageText(own), batch: call.id, index };
		const images = own.flatMap((part) => (part.type === "image" ? [imageLook(end, part, name, pythonStr(fieldOf(args, "path") ?? ""), nested)] : []));

		return [tool, ...images];
	});
};

/** Calls from one message run in order, so a call waits for those before it; its own run is the `durationMs` the tool measured, ending at the result. */
const toolMoments = (call: Call, result: ToolResultMessage): ReadonlyArray<Moment> => {
	const content = result.content;
	const end = result.timestamp;
	const began = result.durationMs === undefined ? call.at : Math.max(call.at, end - result.durationMs);
	const tool: ToolMoment = { kind: "tool", id: call.id, at: began, end, name: call.name, args: call.arguments, ok: !result.isError, result: messageText(content) };

	if (call.name === "parallel") return [tool, ...batchMoments({ ...call, at: began }, content, end)];
	const label = pythonStr(call.arguments["path"] ?? "");

	return [tool, ...content.flatMap((part) => (part.type === "image" ? [imageLook(end, part, call.name, label, call.id)] : []))];
};

/** How long `sqlite3.connect` waits for a lock, as when another reader is recovering the WAL index. */
const PYTHON_BUSY_TIMEOUT_MS = 5000;

const MAIN_CONVERSATION = "SELECT record FROM entries WHERE conversation_id = (SELECT min(id) FROM conversations WHERE owner_conversation_id IS NULL) ORDER BY id";

const records = (path: string, query: string): ReadonlyArray<EntryRecord> => {
	const db = new Database(path, { readonly: true });

	try {
		db.run(`PRAGMA busy_timeout = ${PYTHON_BUSY_TIMEOUT_MS}`);

		if (db.query("SELECT 1 FROM sqlite_master WHERE name = 'entries'").get() === null) return [];

		// SAFETY: pi-durable writes `record` as its own EntryRecord JSON, and this reader runs against the pi-durable version the sandbox pins.
		return db
			.query<{ record: string }, []>(query)
			.all()
			.map((row) => JSON.parse(row.record) as EntryRecord);
	} finally {
		db.close();
	}
};

/** The main conversation: events, the model's words and thinking, and each tool call joined to its result. A run that has not made its store yet has none. */
export const readSession = (path: string): Array<Moment> => {
	if (!existsSync(path)) return [];
	const calls = new Map<string, Call>();
	const messages: ReadonlyArray<Message> = records(path, MAIN_CONVERSATION).flatMap((entry) => entry.model ?? []);

	return messages.flatMap((message): ReadonlyArray<Moment> => {
		switch (message.role) {
			case "user":
				return [{ kind: "event", at: message.timestamp, text: messageText(message.content) }];
			case "assistant": {
				const done = message.timestamp + (message.durationMs ?? 0);
				const text = message.content.flatMap((part) => (part.type === "text" && pythonStrip(part.text) !== "" ? [part.text] : [])).join("\n\n");
				const thinking = message.content.flatMap((part) => (part.type === "thinking" && pythonStrip(part.thinking) !== "" ? [pythonStrip(part.thinking)] : [])).join("\n\n");

				for (const part of message.content) {
					if (part.type === "toolCall") calls.set(part.id, { id: part.id, name: part.name, arguments: part.arguments, at: done });
				}

				return text !== "" || thinking !== "" ? [{ kind: "words", at: done, text, thinking }] : [];
			}

			case "toolResult": {
				const call = calls.get(message.toolCallId);

				if (call === undefined) return [];
				calls.delete(message.toolCallId);

				return toolMoments(call, message);
			}

			case "system":
				return [];
		}
	});
};

const blobText = (blobs: string, name: Json | undefined): string | null => (Predicate.isString(name) ? (readText(join(blobs, name)) ?? null) : null);

type ExecutionMoment = Extract<Moment, { kind: "execution" }>;

/**
 * The main loop's turns, the executions, their logs and the model calls agent code made, with the images those calls sent.
 * An execution is known from its `hello` line while it is open, and from its `execution` span, with its source, once it ended.
 */
const readTrace = (path: string, blobs: string) => {
	const moments: Array<Moment> = [];
	const executions = new Map<string, ExecutionMoment>();

	const spans = jsonLines(path, (line) => {
		const parsed = parseTraceLine(line);

		return parsed.isOk() ? parsed.value : undefined;
	});

	for (const span of spans) {
		const attrs: { readonly [key: string]: Json } = span.attrs;
		const end = isoMs(span.end ?? span.start);

		if (span.kind === "event" && span.name === "hello" && span.status === "ok" && span.execution !== null && span.execution !== "" && truthy(attrs["program"])) {
			const program = attrs["program"];
			const path = Predicate.isString(program) ? program : textOr(fieldOf(program, "path"));
			executions.set(span.execution, {
				kind: "execution",
				at: isoMs(span.start),
				end: null,
				execution: span.execution,
				program: path,
				source: null,
				claimedParent: textOr(attrs["claimedParent"]),
				bash: null,
				spendUsd: null,
			});
		} else if (span.kind === "execution" && truthy(attrs["program"]) && span.execution !== null) {
			const started = executions.get(span.execution);
			executions.set(span.execution, {
				kind: "execution",
				at: started?.at ?? isoMs(span.start),
				end,
				execution: span.execution,
				program: textOr(attrs["program"]),
				source: blobText(blobs, attrs["source"]),
				claimedParent: span.parent,
				bash: null,
				spendUsd: numberOr(attrs["spendUsd"]),
			});
		} else if (span.kind === "log") {
			const fields = Object.fromEntries(Object.entries(attrs).filter(([key]) => key !== "level"));
			moments.push({ kind: "log", at: isoMs(span.start), execution: span.execution, event: span.name, level: pythonStr(attrs["level"] ?? "info"), fields });
		} else if (span.kind === "turn" || span.kind === "compaction") {
			moments.push({
				kind: span.kind,
				at: isoMs(span.start),
				end,
				model: textOr(attrs["model"]),
				tokens: truthy(attrs["tokens"]) ? jsonOr(attrs["tokens"], {}) : {},
				cost: orZero(attrs["cost"]),
				playedMs: numberOr(attrs["playedMs"]),
				error: attrs["error"] ?? null,
				task: textOr(attrs["task"]),
			});
		} else if (span.kind === "model-call") {
			const blobsSent = attrs["imageBlobs"];
			const images = Array.isArray(blobsSent) ? blobsSent.filter(Predicate.isString) : [];
			const at = isoMs(span.start);
			moments.push({
				kind: "llm",
				at,
				end,
				name: span.name,
				alias: textOr(attrs["alias"]),
				status: span.status,
				cost: orZero(attrs["cost"]),
				tokens: truthy(attrs["tokens"]) ? jsonOr(attrs["tokens"], {}) : {},
				prompt: blobText(blobs, attrs["requestBlob"]),
				answer: blobText(blobs, attrs["answerBlob"]),
				images,
			});
			moments.push(...images.map((image, i): Moment => ({ kind: "look", at, image, via: span.name, label: `${span.name} image ${i + 1} of ${images.length}`, call: null })));
		}
	}

	return { moments, executions: [...executions.values()], latency: latency(spans) };
};

const LOG_CHARS = 200_000;

/** How a bash command ended, in the words the page shows; `interrupted` for one that never ended in a run that has. */
const bashStatus = (status: BashStatus): string => {
	switch (status.kind) {
		case "exited":
			return status.code > 128 && status.code <= 192 ? `exit ${status.code} (signal ${status.code - 128})` : `exit ${status.code}`;
		case "timed-out":
			return "timed out";
		case "run-ended":
			return "ended by the run's end";
		case "failed":
			return `failed: ${status.message}`;
		case "aborted":
		case "interrupted":
			return status.kind;
	}
};

type BashMoment = Extract<Moment, { kind: "bash" }>;

const bashMoment = (record: RecordedBashRecord, savedWorkspace: string, finished: boolean): BashMoment => {
	const log = join(savedWorkspace, ".bash", `${record.id}.log`);
	const output = isFile(log) ? pythonSlice(readText(log) ?? "", -LOG_CHARS) : null;
	const { end } = record;

	return {
		kind: "bash",
		at: isoMs(record.startedAt),
		end: end === null ? null : isoMs(end.at),
		id: record.id,
		command: record.command,
		mode: record.mode,
		span: record.span,
		status: end === null ? (finished ? "interrupted" : null) : bashStatus(end.status),
		tail: end?.tail ?? null,
		output,
	};
};

/** The run's bash commands in id order; `finished` says the run has stopped, so a command with no end was interrupted. */
const readBash = (dir: string, savedWorkspace: string, finished: boolean): ReadonlyArray<BashMoment> => {
	if (!isDirectory(dir)) return [];

	const found = readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => {
			const path = join(dir, name);
			const parsed = parseRecordedBashRecord(readText(path) ?? "");

			if (parsed.isErr()) throw unreadable(path, parsed.error.message);

			return parsed.value;
		});

	return found.toSorted((a, b) => a.id - b.id).map((record) => bashMoment(record, savedWorkspace, finished));
};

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

/** Names on each `bash` call the command it started: the first unclaimed one with its command that started after the call. */
const joinBash = (tools: ReadonlyArray<ToolMoment>, commands: ReadonlyArray<BashMoment>): ReadonlyMap<ToolMoment, number> => {
	const free = [...commands];
	const started = new Map<ToolMoment, number>();

	for (const tool of tools.filter((moment) => moment.name === "bash").toSorted((a, b) => a.at - b.at)) {
		const index = free.findIndex((command) => command.command === fieldOf(tool.args, "command") && command.at >= tool.at);
		const found = free[index];

		if (found !== undefined) {
			started.set(tool, found.id);
			free.splice(index, 1);
		}
	}

	return started;
};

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

const sessionImages = new Map<string, { readonly stamp: string; readonly images: ReadonlyMap<string, ImageContent> }>();

/** Every image in the session store by its name (`blobName`); `stamp` names the store's state. */
const imagesIn = (session: string, state: string): ReadonlyMap<string, ImageContent> => {
	const cached = sessionImages.get(session);

	if (cached !== undefined && cached.stamp === state) return cached.images;
	const images = new Map<string, ImageContent>();

	for (const message of records(session, "SELECT record FROM entries").flatMap((entry) => entry.model ?? [])) {
		if (message.role === "system" || !Array.isArray(message.content)) continue;

		for (const part of message.content) if (part.type === "image") images.set(blobName(part.data), part);
	}

	sessionImages.set(session, { stamp: state, images });

	return images;
};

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
