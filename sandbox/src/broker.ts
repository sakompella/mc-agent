import { chmodSync, closeSync, constants, openSync, realpathSync, rmSync, statSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Result, TaggedError } from "better-result";
import { isInside } from "./paths.ts";
import { ProtocolError, parseRequest, type Request, type Response } from "./protocol.ts";

/** Where `log` requests go. It returns the record's number in the run, from 1. */
export type Trace = { append: (event: string, fields: Record<string, string | number | boolean | null>) => Result<number, ProtocolError> };

export class TraceNotOpened extends TaggedError("TraceNotOpened")<{ message: string }> {}

export type TraceFile = Trace & { close: () => void };

const APPEND_NOFOLLOW = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;

/**
 * A trace that appends one JSON line per record to a file: time, run id, number, event and fields.
 * The file is opened once, without following a symlink, and written through that descriptor, so nothing that later replaces the path changes where records go.
 * A trace file inside `workspace`, the one directory the container can write, is refused.
 */
export const openTraceFile = (path: string, workspace: string, runId: string, now: () => Date): Result<TraceFile, TraceNotOpened> => {
	const refuse = (why: string): Result<TraceFile, TraceNotOpened> => Result.err(new TraceNotOpened({ message: `trace file ${path} ${why}` }));
	const where = Result.try(() => ({ trace: join(realpathSync(dirname(resolve(path))), basename(path)), workspace: realpathSync(workspace) }));

	if (where.isErr()) return refuse(`or the workspace ${workspace} cannot be resolved`);

	if (isInside(where.value.workspace, where.value.trace)) return refuse(`is inside the workspace ${workspace}`);
	const fd = Result.try(() => openSync(path, APPEND_NOFOLLOW, 0o600));

	if (fd.isErr()) return refuse("cannot be opened for appending; a symlink is refused");
	let seq = 0;

	return Result.ok({
		close: () => closeSync(fd.value),
		append: (event, fields) => {
			const line = `${JSON.stringify({ ts: now().toISOString(), run: runId, seq: seq + 1, kind: "log", event, fields })}\n`;
			const written = Result.try(() => writeSync(fd.value, line));

			if (written.isErr()) return Result.err(new ProtocolError({ code: "trace-failed", message: "the trace file could not be written", id: null }));
			seq += 1;

			return Result.ok(seq);
		},
	});
};

const answer = (request: Request, trace: Trace): Response => {
	switch (request.kind) {
		case "ping":
			return { id: request.id, ok: true, result: { pong: true } };
		case "log": {
			const written = trace.append(request.event, request.fields ?? {});

			return written.isOk()
				? { id: request.id, ok: true, result: { seq: written.value } }
				: { id: request.id, ok: false, error: { code: written.error.code, message: written.error.message } };
		}
	}
};

/** One request line in, one response line out. Never throws. */
export const respond = (line: string, trace: Trace): string => {
	const request = parseRequest(line);
	const response: Response = request.isOk() ? answer(request.value, trace) : { id: request.error.id, ok: false, error: { code: request.error.code, message: request.error.message } };

	return `${JSON.stringify(response)}\n`;
};

const MAX_LINE_CHARS = 64 * 1024;

const TOO_LARGE: Response = { id: null, ok: false, error: { code: "too-large", message: `a request line is at most ${MAX_LINE_CHARS} characters` } };

export class BrokerNotStarted extends TaggedError("BrokerNotStarted")<{ message: string }> {}

export type Broker = { readonly socketPath: string; stop: () => void };

type Connection = { pending: string; decoder: TextDecoder };

const hangUpTooLarge = (socket: Bun.Socket<Connection>): void => {
	socket.end(`${JSON.stringify(TOO_LARGE)}\n`);
};

/**
 * Listen on a unix socket. The socket is mode 0666 so the container's mapped uid can connect, so its directory must be private to the host user: a directory open to group or others is refused.
 * The trace file belongs outside the workspace; `openTraceFile` refuses one inside it.
 */
export const startBroker = (socketPath: string, trace: Trace): Result<Broker, BrokerNotStarted> => {
	const dirMode = Result.try(() => statSync(dirname(socketPath)).mode);

	if (dirMode.isErr()) return Result.err(new BrokerNotStarted({ message: `the directory of ${socketPath} cannot be read` }));

	if ((dirMode.value & 0o077) !== 0) return Result.err(new BrokerNotStarted({ message: `the directory of ${socketPath} is open to group or others; use mode 0700` }));

	const listener = Result.try(() =>
		Bun.listen<Connection>({
			unix: socketPath,
			socket: {
				open: (socket) => {
					socket.data = { pending: "", decoder: new TextDecoder() };
				},
				data: (socket, chunk) => {
					const lines = (socket.data.pending + socket.data.decoder.decode(chunk, { stream: true })).split("\n");

					socket.data.pending = lines.pop() ?? "";

					for (const line of lines) {
						if (line.length > MAX_LINE_CHARS) {
							hangUpTooLarge(socket);

							return;
						}

						if (line.trim() !== "") socket.write(respond(line, trace));
					}

					if (socket.data.pending.length > MAX_LINE_CHARS) hangUpTooLarge(socket);
				},
			},
		}),
	);

	if (listener.isErr()) return Result.err(new BrokerNotStarted({ message: `cannot listen on ${socketPath}: ${String(listener.error)}` }));
	chmodSync(socketPath, 0o666);

	return Result.ok({
		socketPath,
		stop: () => {
			listener.value.stop(true);
			rmSync(socketPath, { force: true });
		},
	});
};
