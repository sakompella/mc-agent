import { ExecutionError, FileError, type FileInfo, type LineScan, type TextLine, type ShellExecResult, type WatchChange } from "@earendil-works/pi-durable/env";

import type { Readable, Writable } from "node:stream";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

// Container code can write this channel via /proc/1/fd/1. Replies are untrusted.
// A valid forgery can only lie to the same agent; it grants no host capability.
export const ENV_WRITE_CHUNK_BYTES = 512 * 1024;

export const ENV_LINE_BYTES = 8 * 1024 * 1024;

export const ENV_STDERR_BYTES = 16 * 1024;

export const ENV_WRITE_QUEUE_BYTES = 16 * 1024 * 1024;

export const ENV_STARTUP_MS = 10_000;

export const ENV_ABORT_MS = 1_000;

const RequestSchema = Type.Union([
	Type.Object(
		{
			kind: Type.Literal("call"),
			id: Type.Integer(),
			target: Type.Integer(),
			method: Type.String(),
			args: Type.Array(Type.Unknown()),
			cwd: Type.String(),
			aborted: Type.Boolean(),
		},
		{ additionalProperties: false },
	),
	Type.Object({ kind: Type.Literal("cancel"), id: Type.Integer() }, { additionalProperties: false }),
]);

const ReplySchema = Type.Union([
	Type.Object({
		kind: Type.Literal("result"),
		id: Type.Integer(),
		value: Type.Optional(Type.Union([Type.Null(), Type.Boolean(), Type.Number(), Type.String(), Type.Object({}, { additionalProperties: true }), Type.Array(Type.Unknown())])),
	}),
	Type.Object(
		{
			kind: Type.Literal("output"),
			id: Type.Integer(),
			text: Type.String(),
			stream: Type.Union([Type.Literal("stdout"), Type.Literal("stderr")]),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("change"),
			id: Type.Integer(),
			value: Type.Unknown(),
		},
		{ additionalProperties: false },
	),
]);

export type WireValue =
	| undefined
	| null
	| boolean
	| number
	| string
	| Uint8Array
	| FileError
	| ExecutionError
	| FileInfo
	| LineScan
	| TextLine
	| ShellExecResult
	| WatchChange
	| { ok: true; value: WireValue | void }
	| { ok: false; error: FileError | ExecutionError }
	| { handle: number; mode: "native" | "polling" }
	| { entries: FileInfo[]; done: boolean }
	| readonly WireValue[]
	| { $bytes: string }
	| { $fileError: string; message: string; path?: string }
	| { $executionError: string; message: string; spillPath?: string };

const Bytes = Type.Object({ $bytes: Type.String() });

const FileFailure = Type.Object({
	$fileError: Type.Union([
		Type.Literal("aborted"),
		Type.Literal("not_found"),
		Type.Literal("permission_denied"),
		Type.Literal("not_directory"),
		Type.Literal("is_directory"),
		Type.Literal("invalid"),
		Type.Literal("not_supported"),
		Type.Literal("unknown"),
	]),
	message: Type.String(),
	path: Type.Optional(Type.String()),
});

const ExecFailure = Type.Object({
	$executionError: Type.Union([
		Type.Literal("aborted"),
		Type.Literal("timeout"),
		Type.Literal("shell_unavailable"),
		Type.Literal("spawn_error"),
		Type.Literal("callback_error"),
		Type.Literal("unknown"),
	]),
	message: Type.String(),
	spillPath: Type.Optional(Type.String()),
});

export type Request = Static<typeof RequestSchema>;

export type Reply = Static<typeof ReplySchema>;

type Encoded = undefined | null | boolean | number | string | Encoded[] | { [key: string]: Encoded };

function encode(value: WireValue | Request | Reply): Encoded {
	if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("base64") };

	if (value instanceof FileError) return { $fileError: value.code, message: value.message, path: value.path };

	if (value instanceof ExecutionError) return { $executionError: value.code, message: value.message, spillPath: value.spillPath };

	if (Array.isArray(value)) return value.map(encode);

	if (value instanceof Object) return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, encode(field)]));

	return value;
}

export function send(stream: Writable, message: Request | Reply): void {
	const line = `${JSON.stringify(encode(message))}\n`;

	if (Buffer.byteLength(line) > ENV_LINE_BYTES || stream.writableLength + Buffer.byteLength(line) > ENV_WRITE_QUEUE_BYTES) throw new Error("Environment message exceeds limit");
	stream.write(line);
}

async function* lines(stream: Readable): AsyncGenerator<string> {
	let buffered: Buffer[] = [];
	let length = 0;

	for await (const chunk of stream) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		let start = 0;

		for (let index = 0; index < bytes.length; index++) {
			if (bytes[index] !== 10) continue;

			if (length + index - start > ENV_LINE_BYTES) throw new Error("Environment line exceeds limit");
			buffered.push(bytes.subarray(start, index));
			yield Buffer.concat(buffered).toString("utf8");
			buffered = [];
			length = 0;
			start = index + 1;
		}

		if (length + bytes.length - start > ENV_LINE_BYTES) throw new Error("Environment line exceeds limit");

		if (start < bytes.length) {
			buffered.push(bytes.subarray(start));
			length += bytes.length - start;
		}
	}

	if (length !== 0) throw new Error("Incomplete environment line");
}

function decode(line: string): WireValue {
	return JSON.parse(line, (_key, value: WireValue) => {
		if (Value.Check(Bytes, value)) return Buffer.from(value.$bytes, "base64");

		if (Value.Check(FileFailure, value)) return new FileError(value.$fileError, value.message, value.path);

		if (Value.Check(ExecFailure, value)) {
			const error = new ExecutionError(value.$executionError, value.message);

			error.spillPath = value.spillPath;

			return error;
		}

		return value;
	});
}

export async function readRequests(stream: Readable, accept: (request: Request) => void): Promise<void> {
	for await (const line of lines(stream)) {
		const message = decode(line);

		if (!Value.Check(RequestSchema, message)) throw new Error("Invalid environment request");
		accept(message);
	}
}

export async function readReplies(stream: Readable, accept: (reply: Reply) => void): Promise<void> {
	for await (const line of lines(stream)) {
		const message = decode(line);

		if (!Value.Check(ReplySchema, message)) throw new Error("Invalid environment reply");
		accept(message);
	}
}

const Info = Type.Object(
	{
		name: Type.String(),
		path: Type.String(),
		kind: Type.Union([Type.Literal("file"), Type.Literal("directory"), Type.Literal("symlink")]),
		size: Type.Number(),
		mtimeMs: Type.Number(),
	},
	{ additionalProperties: false },
);

const Scan = Type.Object(
	{
		newlines: Type.Number(),
		start: Type.Number(),
		end: Type.Number(),
		firstLineEnd: Type.Number(),
		lastLineStart: Type.Number(),
		selectedBytes: Type.Number(),
		firstLineBytes: Type.Number(),
	},
	{ additionalProperties: false },
);

const Exec = Type.Object({ exitCode: Type.Integer(), spillPath: Type.Optional(Type.String()) }, { additionalProperties: false });

export const Change = Type.Union([
	Type.Object({ paths: Type.Array(Type.String()) }, { additionalProperties: false }),
	Type.Object({ overflow: Type.Literal(true) }, { additionalProperties: false }),
	Type.Object({ error: Type.Unknown() }, { additionalProperties: false }),
]);

/** The calls of the environment itself (target 0). */
export type EnvMethod =
	| "absolutePath"
	| "joinPath"
	| "readTextFile"
	| "readTextLines"
	| "readBinaryFile"
	| "writeFile"
	| "appendFile"
	| "truncateFile"
	| "flushFile"
	| "renameFile"
	| "fileInfo"
	| "listDir"
	| "canonicalPath"
	| "exists"
	| "createDir"
	| "remove"
	| "createTempDir"
	| "createTempFile"
	| "exec"
	| "watch"
	| "openBinaryReader"
	| "openDirReader"
	| "openTextLineReader";

/** The calls on a reader or watcher that an environment call opened (its handle is the call's target). */
export type ReaderMethod = "close" | "info" | "read" | "scanLines" | "readLine" | "next";

const Envelope = Type.Union([
	Type.Object({ ok: Type.Literal(true), value: Type.Optional(Type.Unknown()) }, { additionalProperties: false }),
	Type.Object({ ok: Type.Literal(false), error: Type.Unknown() }, { additionalProperties: false }),
]);

/** The value of a successful result. */
type Body = WireValue | void;

const isString = (body: Body): boolean => Value.Check(Type.String(), body);

const isHandle = (body: Body): boolean => Value.Check(Type.Integer({ minimum: 1 }), body);

const isBytes = (body: Body): boolean => body instanceof Uint8Array;

const isNothing = (body: Body): boolean => body === undefined;

/** What the value of each method's successful result must be, one check for each method; `close` answers no envelope. */
const RESULT_BODIES: Record<Exclude<EnvMethod | ReaderMethod, "close">, (body: Body) => boolean> = {
	exec: (body) => Value.Check(Exec, body),
	fileInfo: (body) => Value.Check(Info, body),
	info: (body) => Value.Check(Info, body),
	listDir: (body) => Value.Check(Type.Array(Info), body),
	scanLines: (body) => Value.Check(Scan, body),
	readLine: (body) => body === undefined || Value.Check(Type.Object({ text: Type.String(), terminated: Type.Boolean() }, { additionalProperties: false }), body),
	next: (body) => Value.Check(Type.Object({ entries: Type.Array(Info), done: Type.Boolean() }, { additionalProperties: false }), body),
	watch: (body) => Value.Check(Type.Object({ handle: Type.Integer({ minimum: 1 }), mode: Type.Union([Type.Literal("native"), Type.Literal("polling")]) }, { additionalProperties: false }), body),
	openBinaryReader: isHandle,
	openTextLineReader: isHandle,
	openDirReader: isHandle,
	read: isBytes,
	readBinaryFile: isBytes,
	readTextLines: (body) => Value.Check(Type.Array(Type.String()), body),
	exists: (body) => Value.Check(Type.Boolean(), body),
	absolutePath: isString,
	joinPath: isString,
	canonicalPath: isString,
	readTextFile: isString,
	createTempDir: isString,
	createTempFile: isString,
	writeFile: isNothing,
	appendFile: isNothing,
	truncateFile: isNothing,
	flushFile: isNothing,
	renameFile: isNothing,
	createDir: isNothing,
	remove: isNothing,
};

const hasBody = (method: string): method is keyof typeof RESULT_BODIES => Object.hasOwn(RESULT_BODIES, method);

export function validResult(method: string, value: WireValue): boolean {
	if (method === "close") return value === undefined;

	if (!Value.Check(Envelope, value)) return false;

	if (!value.ok) return method === "exec" ? value.error instanceof ExecutionError : value.error instanceof FileError;

	return hasBody(method) ? RESULT_BODIES[method](value.value) : isNothing(value.value);
}
