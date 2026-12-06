import { latency } from "@lamo/liveeval/code-metrics";
import { fieldOf, type Json } from "@lamo/core/json";
import { pythonStr } from "@lamo/core/python-text";
import { join } from "node:path";
import { Predicate } from "effect";
import { parseTraceLine, type TraceLine } from "../../../sandbox/src/records.ts";
import type { Moment } from "../wire.ts";
import { isoMs, readText, truthy } from "./python.ts";
import { jsonLines } from "./record-files.ts";

const textOr = (value: Json | undefined): string | null => (Predicate.isString(value) ? value : null);

const numberOr = (value: Json | undefined): number | null => (Predicate.isNumber(value) ? value : null);

const jsonOr = (value: Json | undefined, fallback: Json): Json => value ?? fallback;

const orZero = (value: Json | undefined): number => (Predicate.isNumber(value) && value !== 0 ? value : 0);

const blobText = (blobs: string, name: Json | undefined): string | null => (Predicate.isString(name) ? (readText(join(blobs, name)) ?? null) : null);

type ExecutionMoment = Extract<Moment, { kind: "execution" }>;

/** What reading the trace has found so far. */
interface Traced {
	readonly blobs: string;
	readonly moments: Array<Moment>;
	readonly executions: Map<string, ExecutionMoment>;
}

const attrsOf = (span: TraceLine): { readonly [key: string]: Json } => span.attrs;

/** An execution's `hello` line: it started, and is open until its `execution` span. */
const helloSpan = (span: TraceLine, traced: Traced): void => {
	const attrs = attrsOf(span);

	if (span.name !== "hello" || span.status !== "ok" || span.execution === null || span.execution === "" || !truthy(attrs["program"])) return;
	const program = attrs["program"];
	const path = Predicate.isString(program) ? program : textOr(fieldOf(program, "path"));
	traced.executions.set(span.execution, {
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
};

const executionSpan = (span: TraceLine, traced: Traced): void => {
	const attrs = attrsOf(span);

	if (!truthy(attrs["program"]) || span.execution === null) return;
	const started = traced.executions.get(span.execution);
	traced.executions.set(span.execution, {
		kind: "execution",
		at: started?.at ?? isoMs(span.start),
		end: isoMs(span.end ?? span.start),
		execution: span.execution,
		program: textOr(attrs["program"]),
		source: blobText(traced.blobs, attrs["source"]),
		claimedParent: span.parent,
		bash: null,
		spendUsd: numberOr(attrs["spendUsd"]),
	});
};

const logSpan = (span: TraceLine, traced: Traced): void => {
	const attrs = attrsOf(span);
	const fields = Object.fromEntries(Object.entries(attrs).filter(([key]) => key !== "level"));
	traced.moments.push({ kind: "log", at: isoMs(span.start), execution: span.execution, event: span.name, level: pythonStr(attrs["level"] ?? "info"), fields });
};

const turnSpan =
	(kind: "turn" | "compaction") =>
	(span: TraceLine, traced: Traced): void => {
		const attrs = attrsOf(span);
		traced.moments.push({
			kind,
			at: isoMs(span.start),
			end: isoMs(span.end ?? span.start),
			model: textOr(attrs["model"]),
			tokens: truthy(attrs["tokens"]) ? jsonOr(attrs["tokens"], {}) : {},
			cost: attrs["cost"] === null ? null : orZero(attrs["cost"]),
			playedMs: numberOr(attrs["playedMs"]),
			error: attrs["error"] ?? null,
			task: textOr(attrs["task"]),
		});
	};

const modelCallSpan = (span: TraceLine, traced: Traced): void => {
	const attrs = attrsOf(span);
	const blobsSent = attrs["imageBlobs"];
	const images = Array.isArray(blobsSent) ? blobsSent.filter(Predicate.isString) : [];
	const at = isoMs(span.start);
	traced.moments.push({
		kind: "llm",
		at,
		end: isoMs(span.end ?? span.start),
		name: span.name,
		alias: textOr(attrs["alias"]),
		status: span.status,
		cost: attrs["cost"] === null ? null : orZero(attrs["cost"]),
		tokens: truthy(attrs["tokens"]) ? jsonOr(attrs["tokens"], {}) : {},
		prompt: blobText(traced.blobs, attrs["requestBlob"]),
		answer: blobText(traced.blobs, attrs["answerBlob"]),
		images,
	});
	traced.moments.push(...images.map((image, i): Moment => ({ kind: "look", at, image, via: span.name, label: `${span.name} image ${i + 1} of ${images.length}`, call: null })));
};

const skipped = (): void => {};

/** What each kind of span adds to the run's moments; the page reads the other kinds from elsewhere or not at all. */
const SPANS: Readonly<Record<TraceLine["kind"], (span: TraceLine, traced: Traced) => void>> = {
	event: helloSpan,
	execution: executionSpan,
	log: logSpan,
	turn: turnSpan("turn"),
	compaction: turnSpan("compaction"),
	"model-call": modelCallSpan,
	"tool-call": skipped,
	"game-action": skipped,
	observation: skipped,
	papercut: skipped,
	bash: skipped,
	phase: skipped,
};

/**
 * The main loop's turns, the executions, their logs and the model calls agent code made, with the images those calls sent.
 * An execution is known from its `hello` line while it is open, and from its `execution` span, with its source, once it ended.
 */
export const readTrace = (path: string, blobs: string) => {
	const traced: Traced = { blobs, moments: [], executions: new Map() };

	const spans = jsonLines(path, (line) => {
		const parsed = parseTraceLine(line);

		return parsed.isOk() ? parsed.value : undefined;
	});

	for (const span of spans) SPANS[span.kind](span, traced);

	return { moments: traced.moments, executions: [...traced.executions.values()], latency: latency(spans) };
};
