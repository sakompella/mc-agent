import type { HelperRead } from "../../mcsdk/src/public.ts";
import { RESOURCE_LIMITS } from "./resource-limits.ts";
import { rmSync, statSync } from "node:fs";
import type { Socket } from "node:net";
import { dirname } from "node:path";
import { Result } from "better-result";
import { createForks, type Forks } from "./fork.ts";
import { Ownership } from "./control.ts";
import type { Game } from "./game.ts";
import type { Ai } from "./ai.ts";
import type { Images } from "./images.ts";
import { interact } from "./interact.ts";
import { type Death, watchDeaths } from "./respawn.ts";
import { type Answered, outcomeAttrs, outcomeStatus, refusalFields, refusalOf, refused } from "./broker-answer.ts";
import { type Connection, type Execution, type InFlightCall, openExecutions } from "./broker-executions.ts";
import { answerRuntime } from "./broker-runtime.ts";
import { answerSandbox, type SandboxBroker } from "./broker-sandbox.ts";
import { BrokerNotStarted, serve, TOO_LARGE } from "./broker-socket.ts";
import { LOG_LIMITS, type Papercut, parseRuntimeRequest, parseSandboxRequest, type RuntimeResults, type SandboxResults } from "./protocol.ts";
import type { Heartbeats } from "./heartbeats.ts";
import { once, runSteps, type StepFailure } from "./steps.ts";
import { spanId, type Trace, type TraceLine } from "./trace.ts";

export type BrokerOptions = {
	run: string;
	/** The socket mounted into the container, mode 0666 so the container's mapped uid can connect. */
	socketPath: string;
	/** Restricted sandbox socket. Defaults beside the main socket. */
	forkSocketPath?: string;
	/** The runtime's socket, mode 0600, never mounted. */
	runtimeSocketPath: string;
	trace: Trace;
	game: Game;
	reads?: readonly HelperRead[];
	ai?: Ai;
	/** The frames and workspace images AI calls may name; the broker remembers each frame it observes. */
	images?: Images;
	forks?: Forks;
	/** Watch for deaths: keep each death screen's frame, trace the death, press respawn after a short delay, and tell `onDeath`. */
	deaths?: { onDeath: (death: Death) => void };
	/** Hears how many programs are connected, excluding the warm act runtime. */
	onExecutions?: (live: number) => void;
	/** Stores a program's source once and names it, for the execution's trace span. Without it the source is not kept. */
	blob?: (text: string) => string;
	/** Keeps a papercut report where nothing in the sandbox can read it, stamped with the execution that filed it, the report's span and the run's phase (`post-run` once game input is closed), with the parent its execution claimed beside the stamp. */
	papercut: (report: Papercut, stamp: { execution: string; span: string; phase: "play" | "post-run" }, claimed: { parent: string | null }) => void;
	/** The run's heartbeats, which `heartbeat` requests set, list and cancel. Without them those requests are refused. */
	heartbeats?: Pick<Heartbeats, "set" | "list" | "cancel">;
	now?: () => Date;
};

/** `stop` ends the executions, gives up the game's control session and closes the sockets, each step whatever became of the others; it answers the steps that failed, and a second call answers the same. */
export type Broker = {
	/** Leaves the act tool's runtime, the execution of `program` started under act call `span`, out of what `onExecutions` hears: it waits between acts. */
	warmAct(span: string, program: string): void;
	bashCalls: { start: (span: string, id: number) => void; end: (span: string) => InFlightCall | null };
	recordForkParent: (parent: string, fork: string) => void;
	stop: () => Promise<StepFailure[]>;
};

const RATE_LIMITED = "this execution exceeded the refusal rate limit; connection closed";

/** Refuses a socket directory open to group or others, or one that cannot be read. */
const socketDirRefusal = (paths: readonly string[]): BrokerNotStarted | null => {
	for (const path of paths) {
		const dirMode = Result.try(() => statSync(dirname(path)).mode);

		if (dirMode.isErr()) return new BrokerNotStarted({ message: `the directory of ${path} cannot be read` });

		if ((dirMode.value & 0o077) !== 0) return new BrokerNotStarted({ message: `the directory of ${path} is open to group or others; use mode 0700` });
	}

	return null;
};

/** Counts a request and its answer against `execution`: its bytes, and a refusal or failure toward its refusal rate limit unless it is the stack's own limit. */
const countRequest = (execution: Execution, line: string, encoded: string, answered: Answered<SandboxResults>, response: Answered<SandboxResults>["response"]): void => {
	execution.usage.requests++;
	execution.usage.requestBytes += Buffer.byteLength(line) + 1;
	execution.usage.responseBytes += Buffer.byteLength(encoded);

	if (answered.ownLimit === true) return;

	if (!response.ok || answered.status === "error" || answered.status === "unknown") {
		execution.usage.refusals++;
		execution.refusals.count++;
	}
};

/**
 * The broker: the one process that drives the game for a run's programs. It listens on two sockets in directories closed to group and others.
 * The sandbox socket takes the closed set of `SandboxRequest`. Each connection that says `hello` is an execution of its own, and answers nothing but `ping` before it; it ends when the connection closes.
 * An execution takes control with `control.take`, and the newest taker holds it; only the holder may send game actions. Control is freed by `control.release` and by the holder hanging up.
 * The runtime socket pauses and resumes control, closes game input for good at the end of the run, answers forks, and writes the runtime's own trace lines.
 * Every request and its answer become one line of the run's trace.
 */
export const startBroker = async (options: BrokerOptions): Promise<Result<Broker, BrokerNotStarted>> => {
	const { run, trace, game } = options;
	const now = options.now ?? (() => new Date());
	const forkSocketPath = options.forkSocketPath ?? `${options.socketPath}.fork`;
	const socketPaths = [options.socketPath, forkSocketPath, options.runtimeSocketPath];
	const refusal = socketDirRefusal(socketPaths);

	if (refusal !== null) return Result.err(refusal);

	const connections = new WeakMap<Socket, Connection>();
	/** Once the broker stops, no execution starts, so the executions it ends are all there are. */
	let stopping = false;
	const control = new Ownership<Execution>(game);
	const logUsage = { records: 0, bytes: 0 };

	const reserveLog = (text: string): boolean => {
		const bytes = Buffer.byteLength(text, "utf8");

		if (logUsage.records >= LOG_LIMITS.logRecords || logUsage.bytes + bytes > LOG_LIMITS.logBytes) return false;
		logUsage.records += 1;
		logUsage.bytes += bytes;

		return true;
	};

	const forks = options.forks ?? createForks();

	/** Whether the line reached the trace. A line that did not is reported on stderr. */
	const write = (line: Omit<TraceLine, "run">): boolean => {
		const written = trace.write({ run, ...line });

		if (written.isErr()) console.error(`broker: ${written.error.message}`);

		return written.isOk();
	};

	const executions = openExecutions({
		now,
		forks,
		control,
		write,
		blob: options.blob,
		spentOn: (execution) => (options.ai === undefined ? 0 : options.ai.spentOn(execution)),
		onExecutions: options.onExecutions,
	});

	const broker: SandboxBroker = { options, game, control, forks, executions, reserveLog, now };

	/** Closes an execution past its refusal rate limit, after one last refusal and its trace line; answers whether it was. */
	const closedForRefusals = (execution: Execution, line: string, id: string | null, span: string, start: string): boolean => {
		const at = now().getTime();

		if (at - execution.refusals.since >= RESOURCE_LIMITS.brokerRefusalWindowMs) execution.refusals = { since: at, count: 0 };

		if (execution.refusals.count < RESOURCE_LIMITS.brokerRefusalsPerWindow) return false;
		const response = `${JSON.stringify(refusalOf(id, { code: "busy", message: RATE_LIMITED }))}\n`;

		execution.usage.requests++;
		execution.usage.refusals++;
		execution.usage.requestBytes += Buffer.byteLength(line) + 1;
		execution.usage.responseBytes += Buffer.byteLength(response);
		write({ execution: execution.id, span, parent: execution.span, kind: "event", name: "execution.rate-limit", start, end: start, status: "refused", attrs: { code: "busy", message: RATE_LIMITED } });
		execution.socket.write(response);
		void executions.end(execution, "refusal-limit");

		return true;
	};

	/** Answers one line of the sandbox socket and traces it. A log request is its own trace line. */
	const onSandboxLine = async (line: string, socket: Socket, capability: Connection["capability"]): Promise<string> => {
		const connection = connections.get(socket) ?? { socket, capability, execution: null };

		connections.set(socket, connection);
		const start = now().toISOString();
		const span = spanId();
		const request = parseSandboxRequest(line);
		const before = connection.execution;

		if (before?.ended === true) return "";

		if (before !== null) {
			if (closedForRefusals(before, line, request.isOk() ? request.value.id : request.error.id, span, start)) return "";

			if (request.isOk()) before.inFlight.set(span, { execution: before.id, request: request.value.id, kind: request.value.kind, span, start });
		}

		const settled = Promise.withResolvers<void>();
		let traceLater: Promise<void> | null = null;

		before?.calls.add(settled.promise);

		try {
			const answered = request.isOk() ? await answerSandbox(request.value, broker, connection, span) : refused<SandboxResults>(request.error.id, refusalFields(request.error), "request");

			const { execution } = connection;

			const traceLine = {
				execution: execution?.id ?? null,
				span,
				parent: execution?.span ?? null,
				kind: answered.kind,
				name: answered.name,
				start,
				end: now().toISOString(),
				status: answered.status,
				attrs: answered.attrs,
			};

			const { latency } = answered;
			let traced = true;

			if (latency === undefined) traced = write(traceLine);
			else traceLater = latency.then((stages) => void write(stages === null ? traceLine : { ...traceLine, attrs: { ...traceLine.attrs, latency: stages } }));
			const response = traced || answered.kind !== "log" ? answered.response : refusalOf(answered.response.id, { code: "trace-failed", message: "the trace file could not be written" });

			const encoded = `${JSON.stringify(response)}\n`;

			if (execution !== null) countRequest(execution, line, encoded, answered, response);

			return encoded;
		} finally {
			before?.inFlight.delete(span);

			// The execution's line waits for its calls, so it comes after a game action's line that waited for its latency.
			void (traceLater ?? Promise.resolve()).finally(() => {
				settled.resolve();
				before?.calls.delete(settled.promise);
			});
		}
	};

	/** Once the broker stops, a connection with no execution yet gets no answer and is closed. */
	const answerLine = (line: string, socket: Socket, capability: Connection["capability"]): Promise<string> => {
		if (!stopping || (connections.get(socket)?.execution ?? null) !== null) return onSandboxLine(line, socket, capability);
		socket.end();

		return Promise.resolve("");
	};

	const onRuntimeLine = async (line: string): Promise<string> => {
		const start = now().toISOString();
		const request = parseRuntimeRequest(line);
		const answered = request.isOk() ? await answerRuntime(request.value, { control, forks }) : refused<RuntimeResults>(request.error.id, refusalFields(request.error), "request");

		const traced = write(
			answered.line ?? { execution: null, span: spanId(), parent: null, kind: answered.kind, name: answered.name, start, end: now().toISOString(), status: answered.status, attrs: answered.attrs },
		);

		const response = traced || answered.line === undefined ? answered.response : refusalOf(answered.response.id, { code: "trace-failed", message: "the trace file could not be written" });

		return `${JSON.stringify(response)}\n`;
	};

	/** A program that ends or hangs up lets go of the keys at once. */
	const onSandboxClose = (socket: Socket): void => {
		const execution = connections.get(socket)?.execution;

		if (execution !== null && execution !== undefined) void executions.end(execution, "hung-up");
	};

	/** Traces the refusal of a line too large to read. The line itself is not kept. */
	const traceTooLarge = (execution: Execution | null): void => {
		const at = now().toISOString();

		write({ execution: execution?.id ?? null, span: spanId(), parent: execution?.span ?? null, kind: "event", name: "request", start: at, end: at, status: "refused", attrs: { ...TOO_LARGE } });
	};

	const sandbox = await serve(options.socketPath, 0o666, {
		line: (line, socket) => answerLine(line, socket, "main"),
		tooLarge: (socket) => traceTooLarge(connections.get(socket)?.execution ?? null),
		close: onSandboxClose,
	});

	if (sandbox.isErr()) return Result.err(sandbox.error);

	const fork = await serve(forkSocketPath, 0o666, {
		line: (line, socket) => answerLine(line, socket, "fork"),
		tooLarge: (socket) => traceTooLarge(connections.get(socket)?.execution ?? null),
		close: onSandboxClose,
	});

	if (fork.isErr()) {
		sandbox.value.close();

		return Result.err(fork.error);
	}

	const runtime = await serve(options.runtimeSocketPath, 0o600, { line: onRuntimeLine, tooLarge: () => traceTooLarge(null), close: () => undefined });

	if (runtime.isErr()) {
		sandbox.value.close();
		fork.value.close();

		return Result.err(runtime.error);
	}

	await game.events.start();

	const { deaths } = options;

	const deathWatch =
		deaths === undefined
			? null
			: watchDeaths({
					events: game.events,
					observe: () => game.observe(),
					onDeathScreen: async () => (await game.observe([], false))?.screen?.kind === "death",
					keep: (observation) => {
						options.images?.keep(observation);
						options.ai?.observe(observation);
					},
					respawn: () => interact(game, "respawn", control.fence, { key: "respawn" }),
					onDeath: (death) => {
						write({
							execution: null,
							span: spanId(),
							parent: null,
							kind: "event",
							name: "death",
							start: death.at,
							end: now().toISOString(),
							status: outcomeStatus(death.respawn),
							attrs: { seq: death.seq, frame: death.frame, respawn: outcomeAttrs(death.respawn) },
						});
						deaths.onDeath(death);
					},
				});

	return Result.ok({
		warmAct: executions.warmAct,
		bashCalls: executions.bashCalls,
		recordForkParent: executions.recordForkParent,
		stop: once(() => {
			stopping = true;

			return runSteps([
				...[sandbox.value, fork.value].map((server) => ({ name: "socket server", run: () => void server.close() })),
				{ name: "game events", run: async () => void (await Promise.all([deathWatch?.stop(), game.events.stop()])) },
				...executions.live().map((execution) => ({ name: `execution ${execution.id}`, run: () => executions.end(execution, "run-end") })),
				{ name: "ended executions", run: executions.ended },
				{ name: "game", run: () => game.close() },
				{ name: "socket server", run: () => void runtime.value.close() },
				...socketPaths.map((path) => ({ name: `socket ${path}`, run: () => rmSync(path, { force: true }) })),
			]);
		}),
	});
};
