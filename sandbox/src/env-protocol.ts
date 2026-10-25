import { ExecutionError, FileError, type FileInfo, type LineScan, type TextLine, type ShellExecResult, type WatchChange } from "@earendil-works/pi-durable/env";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const RequestSchema = Type.Union([
	Type.Object({
		kind: Type.Literal("call"),
		id: Type.Integer(),
		target: Type.Integer(),
		method: Type.String(),
		args: Type.Array(Type.Unknown()),
		cwd: Type.String(),
		aborted: Type.Boolean(),
	}),
	Type.Object({ kind: Type.Literal("cancel"), id: Type.Integer() }),
]);

const ReplySchema = Type.Union([
	Type.Object({
		kind: Type.Literal("result"),
		id: Type.Integer(),
		value: Type.Optional(Type.Union([Type.Null(), Type.Boolean(), Type.Number(), Type.String(), Type.Object({}, { additionalProperties: true }), Type.Array(Type.Unknown())])),
	}),
	Type.Object({
		kind: Type.Literal("output"),
		id: Type.Integer(),
		text: Type.String(),
		stream: Type.Union([Type.Literal("stdout"), Type.Literal("stderr")]),
	}),
	Type.Object({
		kind: Type.Literal("change"),
		id: Type.Integer(),
		value: Type.Unknown(),
	}),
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

const BufferJson = Type.Object({
	type: Type.Literal("Buffer"),
	data: Type.Array(Type.Number()),
});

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

export function send(stream: Writable, message: Request | Reply): void {
	stream.write(
		`${JSON.stringify(message, (_key, value: WireValue) => {
			if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("base64") };

			if (Value.Check(BufferJson, value)) return { $bytes: Buffer.from(value.data).toString("base64") };

			if (value instanceof FileError)
				return {
					$fileError: value.code,
					message: value.message,
					path: value.path,
				};

			if (value instanceof ExecutionError)
				return {
					$executionError: value.code,
					message: value.message,
					spillPath: value.spillPath,
				};

			return value;
		})}\n`,
	);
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
	for await (const line of createInterface({ input: stream })) {
		const message = decode(line);

		if (!Value.Check(RequestSchema, message)) throw new Error("Invalid environment request");
		accept(message);
	}
}

export async function readReplies(stream: Readable, accept: (reply: Reply) => void): Promise<void> {
	for await (const line of createInterface({ input: stream })) {
		const message = decode(line);

		if (!Value.Check(ReplySchema, message)) throw new Error("Invalid environment reply");
		accept(message);
	}
}
