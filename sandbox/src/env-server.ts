import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { err, FileError, ExecutionError, type BinaryReader, type DirReader, type TextLineReader, type FileWatcher, type Result } from "@earendil-works/pi-durable/env";
import { type EnvMethod, type ReaderMethod, readRequests, send, type Request, type WireValue } from "./env-protocol.ts";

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

type Args = readonly [unknown, unknown];

/** One call's handler: its result, or null when its arguments do not fit. */
type Call = (args: Args, context: Context, request: Extract<Request, { kind: "call" }>) => Promise<WireValue | void> | null;

type ReaderCall = (reader: BinaryReader | DirReader | TextLineReader | FileWatcher, args: Args, context: Context, handle: number) => Promise<WireValue | void> | null;

const isString = (value: unknown): value is string => Value.Check(Type.String(), value);

const isNumber = (value: unknown): value is number => Value.Check(Type.Number(), value);

const isContent = (value: unknown): value is string | Uint8Array => isString(value) || value instanceof Uint8Array;

const CreateDirOptions = Type.Union([Type.Null(), Type.Object({ recursive: Type.Optional(Type.Boolean()) })]);

const RemoveOptions = Type.Union([Type.Null(), Type.Object({ recursive: Type.Optional(Type.Boolean()), force: Type.Optional(Type.Boolean()) })]);

const TempFileOptions = Type.Union([Type.Null(), Type.Object({ prefix: Type.Optional(Type.String()), suffix: Type.Optional(Type.String()) })]);

const ReadTextLinesOptions = Type.Union([Type.Null(), Type.Object({ maxLines: Type.Optional(Type.Number()) })]);

const BinaryReaderOptions = Type.Union([Type.Null(), Type.Object({ noFollow: Type.Optional(Type.Boolean()) })]);

/** The calls on a reader or watcher a call opened, one handler for each `ReaderMethod`. */
const readerCalls: Record<ReaderMethod, ReaderCall> = {
	close: async (reader, _args, context, handle) => {
		await reader.close(context);
		readers.delete(handle);

		return undefined;
	},
	info: (reader, _args, context) => ("info" in reader ? reader.info(context) : null),
	read: (reader, [a, b], context) => ("read" in reader && isNumber(a) && isNumber(b) ? reader.read(a, b, context) : null),
	scanLines: (reader, [a], context) => ("scanLines" in reader && Value.Check(ScanOptions, a) ? reader.scanLines(a, context) : null),
	readLine: (reader, _args, context) => ("readLine" in reader ? reader.readLine(context) : null),
	next: (reader, [a], context) => ("next" in reader && isNumber(a) ? reader.next(a, context) : null),
};

const exec: Call = ([a, b], context, request) => {
	if (!Value.Check(Command, a) || !Value.Check(ExecOptions, b)) return null;

	if (Array.isArray(a) && (a.length === 0 || Bun.which(a[0] ?? "", { PATH: b.env?.PATH ?? process.env.PATH ?? "", cwd: resolve(request.cwd, b.cwd ?? ".") }) === null))
		return Promise.resolve(err<never, ExecutionError>(new ExecutionError("spawn_error", "Program not found")));

	return env.exec(
		["/bin/lamo-process-guardian", ...(isString(a) ? ["/bin/bash", "-c", a] : a)],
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
};

const watch: Call = ([a], context, request) => {
	if (!Value.Check(Type.Array(WatchTargetSchema), a)) return null;

	return (async () => {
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
	})();
};

/** The environment's calls, one handler for each `EnvMethod`. */
const envCalls: Record<EnvMethod, Call> = {
	absolutePath: ([a], context) => (isString(a) ? env.absolutePath(a, context) : null),
	joinPath: ([a], context) => (Value.Check(Type.Array(Type.String()), a) ? env.joinPath(a, context) : null),
	readTextFile: ([a], context) => (isString(a) ? env.readTextFile(a, context) : null),
	readTextLines: ([a, b], context) => (isString(a) && Value.Check(ReadTextLinesOptions, b) ? env.readTextLines(a, b ?? undefined, context) : null),
	readBinaryFile: ([a], context) => (isString(a) ? env.readBinaryFile(a, context) : null),
	writeFile: ([a, b], context) => (isString(a) && isContent(b) ? env.writeFile(a, b, context) : null),
	appendFile: ([a, b], context) => (isString(a) && isContent(b) ? env.appendFile(a, b, context) : null),
	truncateFile: ([a, b], context) => (isString(a) && isNumber(b) ? env.truncateFile(a, b, context) : null),
	flushFile: ([a], context) => (isString(a) ? env.flushFile(a, context) : null),
	renameFile: ([a, b], context) => (isString(a) && isString(b) ? env.renameFile(a, b, context) : null),
	fileInfo: ([a], context) => (isString(a) ? env.fileInfo(a, context) : null),
	listDir: ([a], context) => (isString(a) ? env.listDir(a, context) : null),
	canonicalPath: ([a], context) => (isString(a) ? env.canonicalPath(a, context) : null),
	exists: ([a], context) => (isString(a) ? env.exists(a, context) : null),
	createDir: ([a, b], context) => (isString(a) && Value.Check(CreateDirOptions, b) ? env.createDir(a, b ?? undefined, context) : null),
	remove: ([a, b], context) => (isString(a) && Value.Check(RemoveOptions, b) ? env.remove(a, b ?? undefined, context) : null),
	createTempDir: ([a], context) => (Value.Check(Type.Union([Type.Null(), Type.String()]), a) ? env.createTempDir(a ?? undefined, context) : null),
	createTempFile: ([a], context) => (Value.Check(TempFileOptions, a) ? env.createTempFile(a ?? undefined, context) : null),
	exec,
	watch,
	openBinaryReader: ([a, b], context) => (isString(a) && Value.Check(BinaryReaderOptions, b) ? env.openBinaryReader(a, b ?? undefined, context).then(keep) : null),
	openDirReader: ([a], context) => (isString(a) ? env.openDirReader(a, context).then(keep) : null),
	openTextLineReader: ([a], context) => (isString(a) ? env.openTextLineReader(a, context).then(keep) : null),
};

const isReaderMethod = (method: string): method is ReaderMethod => Object.hasOwn(readerCalls, method);

const isEnvMethod = (method: string): method is EnvMethod => Object.hasOwn(envCalls, method);

async function invoke(request: Extract<Request, { kind: "call" }>, context: Context): Promise<WireValue | void> {
	env.cwd = request.cwd;
	const [a, b] = request.args;

	if (request.target !== 0) {
		const reader = readers.get(request.target);

		if (reader === undefined) return request.method === "close" ? undefined : err<never, FileError>(new FileError("invalid", "Unknown environment handle"));
		const called = isReaderMethod(request.method) ? readerCalls[request.method](reader, [a, b], context, request.target) : null;

		return called ?? err<never, FileError>(new FileError("invalid", "Invalid reader call"));
	}

	const called = isEnvMethod(request.method) ? envCalls[request.method]([a, b], context, request) : null;

	return called ?? err<never, FileError>(new FileError("invalid", "Invalid environment call"));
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
				const error = request.method === "exec" ? new ExecutionError("unknown", "Environment result exceeds transport limit") : new FileError("invalid", "Environment result exceeds transport limit");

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
