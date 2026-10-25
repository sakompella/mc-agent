import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { err, FileError, ExecutionError, type BinaryReader, type DirReader, type TextLineReader, type FileWatcher, type Result } from "@earendil-works/pi-durable/env";
import { readRequests, send, type Request, type WireValue } from "./env-protocol.ts";

import { resolve } from "node:path";

import { Type } from "typebox";
import { Value } from "typebox/value";

const Command = Type.Union([Type.String(), Type.Array(Type.String())]);

const ScanOptions = Type.Object({
	startLine: Type.Number(),
	endLine: Type.Optional(Type.Number()),
});

const WatchTargetSchema = Type.Object({
	path: Type.String(),
	recursive: Type.Optional(Type.Boolean()),
	exclude: Type.Optional(
		Type.Object({
			hidden: Type.Optional(Type.Boolean()),
			names: Type.Optional(Type.Array(Type.String())),
		}),
	),
});

const ExecOptions = Type.Object({
	cwd: Type.Optional(Type.String()),
	env: Type.Optional(Type.Record(Type.String(), Type.String())),
	inheritEnv: Type.Optional(Type.Boolean()),
	timeout: Type.Optional(Type.Number()),
	spill: Type.Optional(Type.Object({ afterBytes: Type.Number(), afterLines: Type.Number() })),
	window: Type.Optional(
		Type.Object({
			maxBytes: Type.Number(),
			maxLines: Type.Number(),
			minIntervalMs: Type.Number(),
			bytesPerSecond: Type.Number(),
		}),
	),
});

const env = new NodeExecutionEnv({ cwd: "/work", shellPath: "/bin/bash" });

const readers = new Map<number, BinaryReader | DirReader | TextLineReader | FileWatcher>();

const calls = new Map<number, AbortController>();

let nextHandle = 0;

async function invoke(request: Extract<Request, { kind: "call" }>, context: Context): Promise<WireValue | void> {
	env.cwd = request.cwd;

	if (request.target !== 0) {
		const reader = readers.get(request.target);

		if (reader === undefined) return request.method === "close" ? undefined : err<never, FileError>(new FileError("invalid", "Unknown environment handle"));
		const [a, b] = request.args;

		switch (request.method) {
			case "close":
				await reader.close(context);
				readers.delete(request.target);

				return undefined;
			case "info":
				if ("info" in reader) return reader.info(context);
				break;
			case "read":
				if ("read" in reader && Value.Check(Type.Number(), a) && Value.Check(Type.Number(), b)) return reader.read(a, b, context);
				break;
			case "scanLines":
				if ("scanLines" in reader && Value.Check(ScanOptions, a)) return reader.scanLines(a, context);
				break;
			case "readLine":
				if ("readLine" in reader) return reader.readLine(context);
				break;
			case "next":
				if ("next" in reader && Value.Check(Type.Number(), a)) return reader.next(a, context);
				break;
		}

		return err<never, FileError>(new FileError("invalid", "Invalid reader call"));
	}

	const [a, b] = request.args;

	switch (request.method) {
		case "absolutePath":
			if (Value.Check(Type.String(), a)) return env.absolutePath(a, context);
			break;
		case "joinPath":
			if (Value.Check(Type.Array(Type.String()), a)) return env.joinPath(a, context);
			break;
		case "readTextFile":
			if (Value.Check(Type.String(), a)) return env.readTextFile(a, context);
			break;
		case "readTextLines":
			if (Value.Check(Type.String(), a) && Value.Check(Type.Union([Type.Null(), Type.Object({ maxLines: Type.Optional(Type.Number()) })]), b))
				return env.readTextLines(a, b ?? undefined, context);
			break;
		case "readBinaryFile":
			if (Value.Check(Type.String(), a)) return env.readBinaryFile(a, context);
			break;
		case "writeFile":
			if (Value.Check(Type.String(), a) && (Value.Check(Type.String(), b) || b instanceof Uint8Array)) return env.writeFile(a, b, context);
			break;
		case "appendFile":
			if (Value.Check(Type.String(), a) && (Value.Check(Type.String(), b) || b instanceof Uint8Array)) return env.appendFile(a, b, context);
			break;
		case "truncateFile":
			if (Value.Check(Type.String(), a) && Value.Check(Type.Number(), b)) return env.truncateFile(a, b, context);
			break;
		case "flushFile":
			if (Value.Check(Type.String(), a)) return env.flushFile(a, context);
			break;
		case "renameFile":
			if (Value.Check(Type.String(), a) && Value.Check(Type.String(), b)) return env.renameFile(a, b, context);
			break;
		case "fileInfo":
			if (Value.Check(Type.String(), a)) return env.fileInfo(a, context);
			break;
		case "listDir":
			if (Value.Check(Type.String(), a)) return env.listDir(a, context);
			break;
		case "canonicalPath":
			if (Value.Check(Type.String(), a)) return env.canonicalPath(a, context);
			break;
		case "exists":
			if (Value.Check(Type.String(), a)) return env.exists(a, context);
			break;
		case "createDir":
			if (Value.Check(Type.String(), a) && Value.Check(Type.Union([Type.Null(), Type.Object({ recursive: Type.Optional(Type.Boolean()) })]), b))
				return env.createDir(a, b ?? undefined, context);
			break;
		case "remove":
			if (
				Value.Check(Type.String(), a) &&
				Value.Check(
					Type.Union([
						Type.Null(),
						Type.Object({
							recursive: Type.Optional(Type.Boolean()),
							force: Type.Optional(Type.Boolean()),
						}),
					]),
					b,
				)
			)
				return env.remove(a, b ?? undefined, context);
			break;
		case "createTempDir":
			if (Value.Check(Type.Union([Type.Null(), Type.String()]), a)) return env.createTempDir(a ?? undefined, context);
			break;
		case "createTempFile":
			if (
				Value.Check(
					Type.Union([
						Type.Null(),
						Type.Object({
							prefix: Type.Optional(Type.String()),
							suffix: Type.Optional(Type.String()),
						}),
					]),
					a,
				)
			)
				return env.createTempFile(a ?? undefined, context);
			break;
		case "exec": {
			if (!Value.Check(Command, a) || !Value.Check(ExecOptions, b)) break;

			if (Array.isArray(a) && (a.length === 0 || Bun.which(a[0] ?? "", { PATH: b.env?.PATH ?? process.env.PATH ?? "", cwd: resolve(request.cwd, b.cwd ?? ".") }) === null))
				return err<never, ExecutionError>(new ExecutionError("spawn_error", "Program not found"));

			const result = await env.exec(
				["/bin/lamo-process-guardian", ...(Value.Check(Type.String(), a) ? ["/bin/bash", "-c", a] : a)],
				{
					...b,
					onOutput: (text, _context, info) =>
						send(process.stdout, {
							kind: "output",
							id: request.id,
							text,
							stream: info.stream,
						}),
				},
				context,
			);

			return result;
		}

		case "watch": {
			if (!Value.Check(Type.Array(WatchTargetSchema), a)) break;

			const result = await env.watch(
				a,
				(change) =>
					send(process.stdout, {
						kind: "change",
						id: request.id,
						value: change,
					}),
				context,
			);

			if (!result.ok) return result;
			const handle = ++nextHandle;
			readers.set(handle, result.value);

			return { ok: true, value: { handle, mode: result.value.mode } };
		}

		case "openBinaryReader": {
			if (!Value.Check(Type.String(), a) || !Value.Check(Type.Union([Type.Null(), Type.Object({ noFollow: Type.Optional(Type.Boolean()) })]), b)) break;

			return keep(await env.openBinaryReader(a, b ?? undefined, context));
		}

		case "openDirReader":
			if (Value.Check(Type.String(), a)) return keep(await env.openDirReader(a, context));
			break;
		case "openTextLineReader":
			if (Value.Check(Type.String(), a)) return keep(await env.openTextLineReader(a, context));
			break;
	}

	return err<never, FileError>(new FileError("invalid", "Invalid environment call"));
}

function keep(result: Result<BinaryReader | DirReader | TextLineReader, FileError>): Result<number, FileError> {
	if (!result.ok) return result;
	const handle = ++nextHandle;
	readers.set(handle, result.value);

	return { ok: true, value: handle };
}

await readRequests(process.stdin, (request) => {
	if (request.kind === "cancel") {
		calls.get(request.id)?.abort();

		return;
	}

	const controller = new AbortController();
	calls.set(request.id, controller);

	if (request.aborted) controller.abort();
	void invoke(request, withAbortSignal(controller.signal, BACKGROUND_CONTEXT))
		.then((value) => {
			try {
				send(process.stdout, { kind: "result", id: request.id, value: value === undefined ? undefined : value });
			} catch {
				const error =
					request.method === "exec"
						? new ExecutionError("unknown", "Environment result exceeds transport limit")
						: new FileError("invalid", "Environment result exceeds transport limit");

				send(process.stdout, { kind: "result", id: request.id, value: { ok: false, error } });
			}
		})
		.catch((error: Error) => {
			const failure = request.method === "exec" ? new ExecutionError("unknown", error.message) : new FileError("unknown", error.message);
			send(process.stdout, { kind: "result", id: request.id, value: { ok: false, error: failure } });
		})
		.finally(() => calls.delete(request.id));
});

for (const controller of calls.values()) controller.abort();

for (const reader of readers.values()) await reader.close(BACKGROUND_CONTEXT);

await env.cleanup(BACKGROUND_CONTEXT);
