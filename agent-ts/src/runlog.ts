import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { Frame } from "./bridge.ts";
import type { Outcome, Steer } from "./episode.ts";
import { localIso } from "./log.ts";
import { indexEntry, type Manifest, sha256, upsertIndex, writeJsonAtomic } from "./manifest.ts";
import type { ModelRequest, RawResponse } from "./model.ts";

/** A frame saved in `frames/`. `file` is relative to the run directory. */
export type FrameRef = { file: string; sha256: string; bytes: number };

/** The request of a call as logged: the image keeps its media type and gets the name and hash of its file instead of its bytes. */
export type LoggedRequest = Omit<ModelRequest, "messages"> & {
	messages: { role: "user"; content: ({ type: "image"; source: { type: "base64"; media_type: string } & FrameRef } | { type: "text"; text: string })[] }[];
};

export function redactRequest(request: ModelRequest, frame: FrameRef): LoggedRequest {
	return {
		...request,
		messages: request.messages.map((message) => ({
			...message,
			content: message.content.map((block) => (block.type === "image" ? { type: "image", source: { type: "base64", media_type: block.source.media_type, ...frame } } : block)),
		})),
	};
}

/** The request as it was sent, from its log line and the frame files. A replay sends this. */
export function restoreRequest(logged: LoggedRequest, readFrame: (file: string) => Uint8Array): ModelRequest {
	return {
		...logged,
		messages: logged.messages.map((message) => ({
			...message,
			content: message.content.map((block) =>
				block.type === "image"
					? { type: "image" as const, source: { type: "base64" as const, media_type: block.source.media_type as "image/png" | "image/jpeg", data: Buffer.from(readFrame(block.source.file)).toString("base64") } }
					: block,
			),
		})),
	};
}

/** What the log keeps of a reply, beyond its text. */
export type ReplyMeta = { stopReason: string | null; modelId: string | null; requestId: string | null; messageId: string | null; thinkingSummary: string | null };

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

export function replyMeta(response: RawResponse | undefined): ReplyMeta {
	if (response === undefined) return { stopReason: null, modelId: null, requestId: null, messageId: null, thinkingSummary: null };
	const content = Array.isArray(response.body.content) ? (response.body.content as { type?: string; thinking?: string }[]) : [];
	const summaries = content.flatMap((block) => (block.type === "thinking" && block.thinking ? [block.thinking.trim()] : []));
	return {
		stopReason: str(response.body.stop_reason),
		modelId: str(response.body.model),
		requestId: response.headers["request-id"] ?? response.headers["x-request-id"] ?? null,
		messageId: str(response.body.id),
		thinkingSummary: summaries.length > 0 ? summaries.join("\n\n") : null,
	};
}

export type CallError = { name: string; message: string; status: number | null; body: string | null };

/** One line of `calls.jsonl`: a model call, whole. Every call is here, also those whose answer was dropped, replaced or failed. */
export type CallRecord = {
	call: string;
	round: number;
	frame_id: number;
	frame: FrameRef;
	/** Age of the frame when the bridge handed it over, and when the request went out. */
	frame_age_fetch_ms: number;
	frame_age_ask_ms: number;
	started_at: string;
	ended_at: string;
	latency_ms: number;
	steer: { line: string; arrived_at: string }[];
	request: LoggedRequest;
	response: RawResponse | null;
	reply_text: string | null;
	usage: JsonObject | null;
	stop_reason: string | null;
	model_id: string | null;
	request_id: string | null;
	message_id: string | null;
	thinking_summary: string | null;
	error: CallError | null;
	timed_out: boolean;
};

export const steerLog = (steer: readonly Steer[]) => steer.map((s) => ({ line: s.line, arrived_at: localIso(s.arrivedAtMs) }));

/** Where a run writes what it sees. The step task calls it and never reads from it. */
export interface Recorder {
	saveFrame(frame: Frame): FrameRef;
	call(record: CallRecord): void;
	event(kind: string, data?: Record<string, unknown>): void;
	bridgeStats(sample: Record<string, unknown>): void;
	/** `resumed` is true when the run directory already held this run. */
	begin(resumed: boolean): void;
	/** `outcome` is null when the process was interrupted before the episode ended. */
	end(result: { outcome: Outcome | null; steps: number | null }): void;
}

export const NO_RECORDER: Recorder = {
	saveFrame: (frame) => ({ file: "", sha256: "", bytes: frame.png.length }),
	call: () => {},
	event: () => {},
	bridgeStats: () => {},
	begin: () => {},
	end: () => {},
};

const SHA_PREFIX = 12;

const walk = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));

export type DirSize = NonNullable<Manifest["size"]>;

export function dirSize(dir: string): DirSize {
	const files = walk(dir).map((path) => ({ path, bytes: statSync(path).size }));
	const frames = files.filter((f) => f.path.startsWith(join(dir, "frames")));
	return { files: files.length, bytes: files.reduce((sum, f) => sum + f.bytes, 0), frame_files: frames.length, frame_bytes: frames.reduce((sum, f) => sum + f.bytes, 0) };
}

/**
 * `logs/runs/<run-id>/`: manifest.json, calls.jsonl, events.jsonl, bridge_stats.jsonl and frames/. The step log (`steps.jsonl`)
 * is written from the episode document when the run ends. Files are appended as things happen, so a killed run keeps what it did.
 */
export class RunLog implements Recorder {
	private readonly frameByHash = new Map<string, string>();
	private manifest: Manifest;

	constructor(
		readonly dir: string,
		initial: Manifest,
		private readonly now: () => number = Date.now,
	) {
		this.manifest = initial;
	}

	private path(name: string): string {
		return join(this.dir, name);
	}

	private append(name: string, value: unknown): void {
		appendFileSync(this.path(name), `${JSON.stringify(value)}\n`);
	}

	begin(resumed: boolean): void {
		mkdirSync(join(this.dir, "frames"), { recursive: true });
		for (const name of readdirSync(join(this.dir, "frames"))) this.frameByHash.set(name.slice(name.indexOf("-") + 1, name.indexOf("-") + 1 + SHA_PREFIX), `frames/${name}`);
		if (resumed && existsSync(this.path("manifest.json"))) {
			const earlier = JSON.parse(readFileSync(this.path("manifest.json"), "utf8")) as Manifest;
			this.manifest = { ...earlier, status: "running", ended_at: null, resumes: earlier.resumes + 1 };
		}
		this.save();
		this.event(resumed ? "resumed" : "started");
	}

	/** Changes manifest fields, for facts learned after the run began. Once the run has ended, the size and the index line follow. */
	update(patch: Partial<Manifest>): void {
		this.manifest = { ...this.manifest, ...patch };
		this.save();
		if (this.manifest.status !== "running") this.settle();
	}

	private settle(): void {
		this.manifest = { ...this.manifest, size: dirSize(this.dir) };
		this.save();
		upsertIndex(join(dirname(this.dir), "index.jsonl"), indexEntry(this.manifest));
	}

	private save(): void {
		writeJsonAtomic(this.path("manifest.json"), this.manifest);
	}

	saveFrame(frame: Frame): FrameRef {
		const hash = sha256(frame.png);
		const known = this.frameByHash.get(hash.slice(0, SHA_PREFIX));
		if (known !== undefined) return { file: known, sha256: hash, bytes: frame.png.length };
		const file = `frames/${String(frame.id).padStart(8, "0")}-${hash.slice(0, SHA_PREFIX)}.png`;
		writeFileSync(`${this.path(file)}.tmp`, frame.png);
		renameSync(`${this.path(file)}.tmp`, this.path(file));
		this.frameByHash.set(hash.slice(0, SHA_PREFIX), file);
		return { file, sha256: hash, bytes: frame.png.length };
	}

	call(record: CallRecord): void {
		this.append("calls.jsonl", record);
	}

	event(kind: string, data: Record<string, unknown> = {}): void {
		this.append("events.jsonl", { t: localIso(this.now()), kind, ...data });
	}

	bridgeStats(sample: Record<string, unknown>): void {
		this.append("bridge_stats.jsonl", { t: localIso(this.now()), ...sample });
	}

	end({ outcome, steps }: { outcome: Outcome | null; steps: number | null }): void {
		mkdirSync(this.dir, { recursive: true });
		this.event("ended", { outcome, steps });
		this.manifest = { ...this.manifest, status: outcome === null ? "interrupted" : "finished", ended_at: localIso(this.now()), outcome, steps: steps ?? this.manifest.steps };
		this.save();
		this.settle();
	}
}
