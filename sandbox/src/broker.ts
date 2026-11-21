import type { HelperRead } from "../../mcsdk/src/public.ts";
import { RESOURCE_LIMITS } from "./resource-limits.ts";
import { chmodSync, rmSync, statSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { Result, TaggedError } from "better-result";
import { type Static, Type } from "typebox";
import { createForks, type Forks } from "./fork.ts";
import { Ownership } from "./control.ts";
import { type ActionLatency, ENCODER_BUSY, type Game } from "./game.ts";
import { commandId } from "./bridge/ids.ts";
import type { Ai } from "./ai.ts";
import type { Images } from "./images.ts";
import { pixelsOf } from "./pixels.ts";
import { FRAMES_OFF_MESSAGE } from "./frames.ts";
import { type JsonSchema, strictSchema } from "./models/structured-output.ts";
import { guiClick, interact } from "./interact.ts";
import { type Death, watchDeaths } from "./respawn.ts";
import {
	type ActionOutcome,
	type GameAction,
	type Papercut,
	PROTOCOL_VERSION,
	LOG_LIMITS,
	NOTE_LIMITS,
	parseRuntimeRequest,
	parseSandboxRequest,
	type ProtocolError,
	type Refusal,
	type Response,
	type RuntimeRequest,
	type RuntimeResults,
	type Received,
	type SandboxRequest,
	type SandboxResults,
} from "./protocol.ts";
import type { MailLine, TeamMember } from "./team.ts";
import { once, runSteps, type StepFailure } from "./steps.ts";
import { type Json, spanId, type Trace, type TraceLine } from "./trace.ts";

const MAX_LINE_CHARS = 64 * 1024;

const NO_CONTROL_MESSAGE =
	"this process does not hold control. Each process (each `bun run`) takes control itself with core.takeControl(), and its control ends when the process ends, or when another process takes it";

const noControlRefusal = (preempted: { by: Execution; at: Date } | null): Refusal => {
	if (preempted === null) return { code: "no-control", message: NO_CONTROL_MESSAGE };
	const by = preempted.by.program ?? preempted.by.id;
	const at = preempted.at.toISOString();

	return { code: "preempted", message: `control was taken by ${by} (execution ${preempted.by.id}) at ${at}; this program has no control`, by, at };
};

const readOffMessage = (off: HelperRead, on: readonly HelperRead[]): string =>
	`the helper read ${off} is off in this run. A run's helper reads are fixed when the run starts, and nothing inside the run can turn one on. On in this run: ${on.length === 0 ? "none" : on.join(", ")}`;

export const InFlightCall = Type.Object({ execution: Type.String(), request: Type.String(), kind: Type.String(), span: Type.String(), start: Type.String() });

export type InFlightCall = Static<typeof InFlightCall>;

/**
 * One connection from the sandbox that said `hello`: a process the agent started. `span` is the execution's span; every request of the execution hangs under it.
 * `claimedParent` and `program` are what the process said of itself in `hello`, claims from inside the sandbox that only label the trace; `source` names the program's source as a blob.
 */
type Execution = {
	id: string;
	span: string;
	claimedParent: string | null;
	program: string | null;
	source: string | null;
	startedAt: string;
	ended: boolean;
	capability: "main" | "fork";
	fork: string | null;
	socket: Socket;
	said: number;
	modelCalls: Set<Promise<unknown>>;
	usage: { requests: number; refusals: number; requestBytes: number; responseBytes: number };
	refusals: { since: number; count: number };
	inFlight: Map<string, InFlightCall>;
	calls: Set<Promise<void>>;
};

/** How the broker came to end an execution: its connection closed (the program exited or was killed, which the broker cannot tell apart; the bash record of its command says), the broker closed it for a flood of refusals, or the run stopped with it connected. */
export type ExecutionEnd = "hung-up" | "refusal-limit" | "run-end";

type Connection = { socket: Socket; capability: "main" | "fork"; execution: Execution | null };

/** What the fork socket, which forks and task children connect to, refuses: they read the game and observe it, and never move the player away from the main agent's programs or speak for it. */
const FORK_REFUSED: ReadonlySet<string> = new Set(["control.take", "control.release", "say", "notify", "message"]);

/** One answer and how its trace line reads. `line` is the whole trace line of a request that is one. */
/** `latency`, for an applied game input, is how it went through the bridge, which its trace line waits for; the answer does not. */
type Answered<Results> = {
	response: Response<Results>;
	kind: TraceLine["kind"];
	name: string;
	status: TraceLine["status"];
	attrs: Record<string, Json>;
	/** A refusal that is the stack's own limit, not the program's fault: it does not count toward the execution's refusal rate limit. */
	ownLimit?: true;
	line?: Omit<TraceLine, "run">;
	latency?: Promise<ActionLatency | null>;
};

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
	/** Hears how many executions are connected each time one starts or ends. */
	onExecutions?: (live: number) => void;
	/** Stores a program's source once and names it, for the execution's trace span. Without it the source is not kept. */
	blob?: (text: string) => string;
	/** Keeps a papercut report where nothing in the sandbox can read it, stamped with the execution that filed it, the report's span and the run's phase (`post-run` once game input is closed), with the parent its execution claimed beside the stamp. */
	papercut: (report: Papercut, stamp: { execution: string; span: string; phase: "play" | "post-run" }, claimed: { parent: string | null }) => void;
	/** The team the run plays in: the run's own player name (the sender of every message, never taken from a request), the roster, and where a message line goes (the team's mailbox). Without it `message` is refused. */
	team?: { player: string; roster: readonly TeamMember[]; post: (line: MailLine) => void };
	now?: () => Date;
};

export class BrokerNotStarted extends TaggedError("BrokerNotStarted")<{ message: string }> {}

/** `stop` ends the executions, gives up the game's control session and closes the sockets, each step whatever became of the others; it answers the steps that failed, and a second call answers the same. */
export type Broker = {
	bashCalls: { start: (span: string) => void; end: (span: string) => InFlightCall | null };
	recordForkParent: (parent: string, fork: string) => void;
	stop: () => Promise<StepFailure[]>;
};

const ENCODER_BUSY_REFUSAL: Refusal = { code: "busy", message: "the game client's frame encoders are all taken (another program, the viewer or the recorder is reading frames); ask again" };

const refusalOf = <Results>(id: string | null, error: Refusal): Response<Results> => ({ id, ok: false, error });

const refused = <Results>(id: string | null, error: Refusal, name: string): Answered<Results> => ({ response: refusalOf(id, error), kind: "event", name, status: "refused", attrs: { ...error } });

const outcomeAttrs = (outcome: ActionOutcome): TraceLine["attrs"] => {
	if (outcome.ok) return { ...outcome.value };

	if (outcome.error.kind === "Busy" && outcome.error.reason !== undefined) return { error: outcome.error.kind, reason: outcome.error.reason };

	return { error: outcome.error.kind };
};

const outcomeStatus = (outcome: ActionOutcome): TraceLine["status"] => (outcome.ok ? "ok" : outcome.error.kind === "ApplicationUnknown" ? "unknown" : "error");

/** A game action's or an observation's arguments in its trace line, with `sentAt`, when the program says it sent it. */
const requestAttrs = ({ id, kind: _kind, ...rest }: Received<GameAction | Extract<SandboxRequest, { kind: "observe" }>>) => ({ request: id, ...rest });

/** What a socket does with its connections: answers a line, records a line refused as too large, and lets go of a closed connection. */
type Handlers = { line: (line: string, socket: Socket) => Promise<string>; tooLarge: (socket: Socket) => void; close: (socket: Socket) => void };

const TOO_LARGE: Refusal = { code: "too-large", message: `a request line is at most ${MAX_LINE_CHARS} characters` };

/** Serves `handlers` on a unix socket: one JSON request per line, at most 64 KiB, answered in the order the answers are ready. A longer line is refused once, and the connection closed without reading more. */
const serve = (path: string, mode: number, handlers: Handlers): Promise<Result<Server, BrokerNotStarted>> =>
	new Promise((started) => {
		const server = createServer((socket) => {
			socket.setEncoding("utf8");
			socket.on("error", () => socket.destroy());
			socket.on("close", () => handlers.close(socket));
			void (async () => {
				let pending = "";
				const requests = new Set<Promise<void>>();

				for await (const chunk of socket) {
					pending += String(chunk);
					let newline: number;

					while ((newline = pending.indexOf("\n")) >= 0) {
						const line = pending.slice(0, newline);
						pending = pending.slice(newline + 1);

						if (line.length > MAX_LINE_CHARS) {
							handlers.tooLarge(socket);
							socket.end(`${JSON.stringify(refusalOf(null, TOO_LARGE))}\n`);

							return;
						}

						if (line.trim() === "") continue;

						while (requests.size >= RESOURCE_LIMITS.brokerRequestsInFlight) await Promise.race(requests);

						const request = handlers
							.line(line, socket)
							.then(async (answer) => {
								if (!socket.writable) return;
								const bounded = Buffer.byteLength(answer) <= RESOURCE_LIMITS.brokerResponseBytes ? answer : `${JSON.stringify(refusalOf(JSON.parse(line).id ?? null, TOO_LARGE))}\n`;

								if (!socket.write(bounded))
									await new Promise<void>((resolve) => {
										const done = () => {
											socket.off("drain", done);
											socket.off("close", done);
											resolve();
										};

										socket.once("drain", done);
										socket.once("close", done);
									});
							})
							.catch(() => {
								socket.destroy();
							})
							.finally(() => requests.delete(request));

						requests.add(request);
					}

					if (pending.length > MAX_LINE_CHARS) {
						handlers.tooLarge(socket);
						socket.end(`${JSON.stringify(refusalOf(null, TOO_LARGE))}\n`);

						return;
					}
				}

				await Promise.all(requests);
			})().catch(() => socket.destroy());
		});

		server.on("error", (error) => started(Result.err(new BrokerNotStarted({ message: `cannot listen on ${path}: ${String(error)}` }))));
		server.listen(path, () => {
			chmodSync(path, mode);
			started(Result.ok(server));
		});
	});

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

	for (const path of [options.socketPath, forkSocketPath, options.runtimeSocketPath]) {
		const dirMode = Result.try(() => statSync(dirname(path)).mode);

		if (dirMode.isErr()) return Result.err(new BrokerNotStarted({ message: `the directory of ${path} cannot be read` }));

		if ((dirMode.value & 0o077) !== 0) return Result.err(new BrokerNotStarted({ message: `the directory of ${path} is open to group or others; use mode 0700` }));
	}

	const executions = new Map<string, Execution>();
	const forkParents = new Map<string, string>();
	const bashCalls = new Map<string, InFlightCall | null>();
	const connections = new WeakMap<Socket, Connection>();

	const control = new Ownership<Execution>(game);

	const logUsage = { records: 0, bytes: 0 };

	/** When each note of the last `NOTE_LIMITS.windowMs` was taken, in milliseconds. */
	let notedAt: number[] = [];

	/** When each message of the last `NOTE_LIMITS.windowMs` was sent, in milliseconds; messages have a limit of their own, the notes' numbers. */
	let messagedAt: number[] = [];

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

	const act = async (request: GameAction, execution: Execution): Promise<ActionOutcome> => {
		switch (request.kind) {
			case "move":
				return game.move(execution.id, control.fence, { forward: request.forward, strafe: request.strafe, gait: request.gait, jump: request.jump, durationMs: request.durationMs });
			case "look":
				return game.look(execution.id, control.fence, { yaw: request.yaw, pitch: request.pitch });
			case "aim":
				return game.aim(execution.id, control.fence, { yaw: request.yaw, pitch: request.pitch });
			case "stop":
				return control.stop();
			case "interact":
				return interact(game, execution.id, control.fence, request.input);
			case "gui.click":
				return guiClick(game, execution.id, control.fence, { target: request.target, button: request.button, shift: request.shift, screen: request.screen });
		}
	};

	/** The answer to one request of `connection`. `span` is the span its trace line gets. */
	const answer = async (request: Received<SandboxRequest>, connection: Connection, span: string): Promise<Answered<SandboxResults>> => {
		const { id } = request;
		const ok = <K extends keyof SandboxResults>(result: SandboxResults[K]) => ({ id, ok: true as const, result });
		const { execution, socket } = connection;

		if (request.kind === "ping") return { response: ok<"ping">({ pong: true }), kind: "event", name: "ping", status: "ok", attrs: {} };

		if (request.kind === "hello") {
			if (execution !== null) return refused(id, { code: "bad-request", message: "this connection said hello already" }, "hello");

			if (request.protocol !== PROTOCOL_VERSION) return refused(id, { code: "bad-request", message: `this broker speaks protocol ${PROTOCOL_VERSION}`, field: "/protocol" }, "hello");
			const source = request.program?.source ?? null;

			const started: Execution = {
				id: `x-${spanId().slice(0, 8)}`,
				span: spanId(),
				claimedParent: request.parent ?? null,
				program: request.program?.path ?? null,
				source: source === null ? null : (options.blob?.(source) ?? null),
				startedAt: now().toISOString(),
				ended: false,
				capability: connection.capability,
				fork: connection.capability === "fork" ? (forkParents.get(request.parent ?? "") ?? null) : null,
				socket,
				said: 0,
				modelCalls: new Set(),
				usage: { requests: 0, refusals: 0, requestBytes: 0, responseBytes: 0 },
				refusals: { since: now().getTime(), count: 0 },
				inFlight: new Map(),
				calls: new Set(),
			};

			executions.set(started.id, started);
			options.onExecutions?.(executions.size);
			connection.execution = started;

			return {
				response: ok<"hello">({ run, execution: started.id, protocol: PROTOCOL_VERSION }),
				kind: "event",
				name: "hello",
				status: "ok",
				attrs: { claimedParent: started.claimedParent, program: started.program },
			};
		}

		if (execution === null) return refused(id, { code: "not-bound", message: "send hello first" }, request.kind);

		if (connection.capability === "fork" && FORK_REFUSED.has(request.kind))
			return refused(id, { code: "no-control", message: "this socket cannot control the player, send chat, notify the main conversation or message teammates" }, request.kind);

		if (control.closed && ["control.take", "say", "move", "look", "aim", "stop", "interact", "gui.click"].includes(request.kind))
			return refused(id, { code: "no-control", message: "the run is over: game input is closed" }, request.kind);

		switch (request.kind) {
			case "ai.fork": {
				// SAFETY: the broker parsed the request from one JSON line, so its schema is JSON.
				const schema = request.schema as JsonSchema | undefined;
				const strict = schema === undefined ? undefined : strictSchema(schema);

				if (strict?.isErr())
					return refused(id, { code: "bad-request", message: `the schema at /schema${strict.error.pointer}: ${strict.error.message}`, field: `/schema${strict.error.pointer}` }, request.kind);
				const slot = options.ai?.reserveFork(execution.id);

				if (slot?.isErr()) return refused(id, slot.error, request.kind);

				const answered = await forks.start({ fork: span, parent: span, execution: execution.id, task: request.task, tools: request.tools, schema: strict?.unwrap() }).finally(() => {
					if (slot?.isOk()) slot.value();
				});

				return {
					response: answered.isOk() ? ok<"ai.fork">(answered.value) : refusalOf(id, answered.error),
					kind: "model-call",
					name: request.kind,
					status: answered.isOk() ? "ok" : "refused",
					attrs: { fork: span },
				};
			}

			case "ai.generate":
			case "ai.decide": {
				if (options.ai === undefined) return { ...refused<SandboxResults>(id, { code: "unknown-alias", message: "no model aliases are configured for this run" }, request.kind), kind: "model-call" };
				const calling = options.ai.call(request, execution.id);

				execution.modelCalls.add(calling);
				const answered = await calling.finally(() => execution.modelCalls.delete(calling));

				return {
					response: answered.result.isOk() ? ok<typeof request.kind>(answered.result.value) : refusalOf(id, answered.result.error),
					kind: "model-call",
					name: request.kind,
					status: answered.result.isOk() ? "ok" : "refused",
					attrs: answered.attrs,
				};
			}

			case "events.read": {
				if (request.cursor !== null && request.cursor > game.events.cursor) return refused(id, { code: "bad-request", message: "cursor is past the journal head", field: "/cursor" }, request.kind);
				const batch = await game.events.read(request.cursor, request.waitMs ?? 0);

				return { response: ok<"events.read">(batch), kind: "event", name: request.kind, status: "ok", attrs: { cursor: request.cursor, next: batch.cursor, count: batch.events.length } };
			}

			case "log":
				if (!reserveLog(JSON.stringify({ level: request.level ?? "info", event: request.event, fields: request.fields ?? {} })))
					return refused(id, { code: "quota", message: "the run log record or text limit was reached" }, request.kind);

				return { response: ok<"log">({ span }), kind: "log", name: request.event, status: "ok", attrs: { ...request.fields, level: request.level ?? "info" } };

			case "observe": {
				const offIndex = (request.reads ?? []).findIndex((read) => !options.reads?.includes(read));
				const off = request.reads?.[offIndex];

				if (off !== undefined) return refused(id, { code: "read-off", message: readOffMessage(off, options.reads ?? []), field: `/reads/${offIndex}` }, "observe");

				if (request.pixels === true && !game.frames) return refused(id, { code: "frames-off", message: FRAMES_OFF_MESSAGE, field: "/pixels" }, "observe");
				const observation = await game.observeOrBusy(request.reads);

				if (observation === ENCODER_BUSY) return { ...refused(id, ENCODER_BUSY_REFUSAL, "observe"), ownLimit: true };

				if (observation === null) return refused(id, { code: "client-gone", message: "the game client has no frame or does not answer" }, "observe");

				options.images?.remember(observation);
				options.ai?.observe(observation);
				const pixels = request.pixels === true && observation.png !== null ? pixelsOf(observation.png) : undefined;

				if (pixels === null) return refused(id, { code: "client-gone", message: "the game client's frame is not a PNG the broker can decode" }, "observe");

				const capturedAt = game.fromBridge(Date.parse(observation.capturedAt));

				return {
					response: ok<"observe">(pixels === undefined ? observation : { ...observation, pixels }),
					kind: "observation",
					name: "observe",
					status: "ok",
					attrs: { ...requestAttrs(request), frame: observation.frame, frameCapturedAt: capturedAt },
				};
			}

			case "state": {
				const dump = await game.stateOrBusy(options.reads ?? []);

				if (dump === ENCODER_BUSY) return { ...refused(id, ENCODER_BUSY_REFUSAL, "state"), ownLimit: true };

				if (dump === null) return refused(id, { code: "client-gone", message: "the game client has no frame or does not answer" }, "state");

				return { response: ok<"state">(dump), kind: "observation", name: "state", status: "ok", attrs: { request: id } };
			}

			case "settled": {
				const outcome = await game.settled(request.command);

				return {
					response: ok<"settled">(outcome),
					kind: "event",
					name: request.kind,
					status: outcome.ok ? "ok" : "error",
					attrs: { command: request.command, ...(outcome.ok ? outcome.value : { error: outcome.error.kind }) },
				};
			}

			case "control.status":
				return { response: ok<"control.status">({ held: control.holds(execution) }), kind: "event", name: request.kind, status: "ok", attrs: {} };

			case "control.take": {
				const previous = (await control.grant(execution, now()))?.id ?? null;

				return { response: ok<"control.take">({ held: control.holds(execution) }), kind: "event", name: request.kind, status: "ok", attrs: { previous } };
			}

			case "control.release": {
				const released = await control.revoke(execution);

				return { response: ok<"control.release">({ held: false }), kind: "event", name: request.kind, status: "ok", attrs: { released } };
			}

			case "say": {
				const outcome = await game.say(`${execution.id}.say${++execution.said}`, request.text);

				return { response: ok<"say">(outcome), kind: "game-action", name: request.kind, status: outcomeStatus(outcome), attrs: { request: id, text: request.text, ...outcomeAttrs(outcome) } };
			}

			case "notify": {
				const at = now().getTime();

				notedAt = notedAt.filter((noted) => at - noted < NOTE_LIMITS.windowMs);

				if (notedAt.length >= NOTE_LIMITS.notes) return refused(id, { code: "busy", message: `the run takes at most ${NOTE_LIMITS.notes} notes in ${NOTE_LIMITS.windowMs / 1000} s` }, request.kind);
				notedAt.push(at);
				game.events.append({ kind: "note", execution: execution.id, program: execution.program, text: request.text });
				const seq = game.events.cursor;

				return { response: ok<"notify">({ seq }), kind: "event", name: request.kind, status: "ok", attrs: { seq, text: request.text } };
			}

			case "message": {
				const { team } = options;

				if (team === undefined) return refused(id, { code: "bad-request", message: "this run has no team to message" }, request.kind);

				if (request.to === team.player) return refused(id, { code: "bad-request", message: "that is you: message a teammate, or all", field: "/to" }, request.kind);

				if (request.to !== "all" && !team.roster.some((member) => member.name === request.to))
					return refused(id, { code: "bad-request", message: `${request.to} is not on the team: ${team.roster.map((member) => member.name).join(", ")}, or all`, field: "/to" }, request.kind);
				const at = now().getTime();

				messagedAt = messagedAt.filter((sent) => at - sent < NOTE_LIMITS.windowMs);

				if (messagedAt.length >= NOTE_LIMITS.notes)
					return refused(id, { code: "busy", message: `the run takes at most ${NOTE_LIMITS.notes} messages in ${NOTE_LIMITS.windowMs / 1000} s` }, request.kind);
				messagedAt.push(at);
				team.post({ time: new Date(at).toISOString(), from: team.player, to: request.to, text: request.text });

				return { response: ok<"message">({ sent: true, to: request.to }), kind: "event", name: request.kind, status: "ok", attrs: { to: request.to, text: request.text } };
			}

			case "team.roster": {
				const { team } = options;

				if (team === undefined) return refused(id, { code: "bad-request", message: "this run has no team" }, request.kind);

				return { response: ok<"team.roster">({ player: team.player, roster: team.roster }), kind: "event", name: request.kind, status: "ok", attrs: {} };
			}

			case "papercut": {
				const { id: _id, kind: _kind, sentAt: _sentAt, ...report } = request;

				options.papercut(report, { execution: execution.id, span, phase: control.closed ? "post-run" : "play" }, { parent: execution.claimedParent });

				return { response: ok<"papercut">({ recorded: true }), kind: "papercut", name: request.kind, status: "ok", attrs: { summary: request.summary } };
			}

			case "move":
			case "look":
			case "aim":
			case "stop":
			case "interact":
			case "gui.click": {
				if (!control.holds(execution)) return refused(id, noControlRefusal(control.preemptedBy(execution)), request.kind);
				const outcome = await act(request, execution);

				const answered: Answered<SandboxResults> = {
					response: ok<GameAction["kind"]>(outcome),
					kind: "game-action",
					name: request.kind,
					status: outcomeStatus(outcome),
					attrs: { ...requestAttrs(request), ...outcomeAttrs(outcome) },
				};

				if (outcome.ok) answered.latency = game.latency(commandId(outcome.value.command));

				return answered;
			}
		}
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
			const at = now().getTime();

			if (at - before.refusals.since >= RESOURCE_LIMITS.brokerRefusalWindowMs) before.refusals = { since: at, count: 0 };

			if (before.refusals.count >= RESOURCE_LIMITS.brokerRefusalsPerWindow) {
				const response = `${JSON.stringify(refusalOf(request.isOk() ? request.value.id : request.error.id, { code: "busy", message: "this execution exceeded the refusal rate limit; connection closed" }))}\n`;

				before.usage.requests++;
				before.usage.refusals++;
				before.usage.requestBytes += Buffer.byteLength(line) + 1;
				before.usage.responseBytes += Buffer.byteLength(response);
				write({
					execution: before.id,
					span,
					parent: before.span,
					kind: "event",
					name: "execution.rate-limit",
					start,
					end: start,
					status: "refused",
					attrs: { code: "busy", message: "this execution exceeded the refusal rate limit; connection closed" },
				});
				socket.write(response);
				void end(before, "refusal-limit");

				return "";
			}

			if (request.isOk()) before.inFlight.set(span, { execution: before.id, request: request.value.id, kind: request.value.kind, span, start });
		}

		const settled = Promise.withResolvers<void>();
		let traceLater: Promise<void> | null = null;

		before?.calls.add(settled.promise);

		try {
			const answered = request.isOk() ? await answer(request.value, connection, span) : refused<SandboxResults>(request.error.id, refusalFields(request.error), "request");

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

			if (execution !== null) {
				execution.usage.requests++;
				execution.usage.requestBytes += Buffer.byteLength(line) + 1;
				execution.usage.responseBytes += Buffer.byteLength(encoded);

				if (answered.ownLimit !== true && (!response.ok || answered.status === "error" || answered.status === "unknown")) {
					execution.usage.refusals++;
					execution.refusals.count++;
				}
			}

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

	/** The executions that have ended but whose span is not written yet; the broker stops only once they are. */
	const endings = new Set<Promise<void>>();

	/** Ends an execution: its control, if it held it, is freed at once and its connection is closed; its span is written once all in-flight calls settle, with `endedBy`, request and byte counters and what its paid model calls cost. */
	const end = (execution: Execution, endedBy: ExecutionEnd): Promise<void> => {
		if (execution.ended) return Promise.resolve();
		execution.ended = true;
		const ending = endExecution(execution, endedBy);

		endings.add(ending);
		void ending.finally(() => endings.delete(ending));

		return ending;
	};

	const endExecution = async (execution: Execution, endedBy: ExecutionEnd): Promise<void> => {
		const pending = [...execution.inFlight.values()].at(-1) ?? null;
		const parent = execution.claimedParent;

		if (parent !== null && bashCalls.has(parent) && pending !== null) {
			const previous = bashCalls.get(parent);

			if (previous == null || pending.start >= previous.start) bashCalls.set(parent, pending);
		}

		forks.cancel(execution.id);
		executions.delete(execution.id);
		options.onExecutions?.(executions.size);
		await control.revoke(execution);
		execution.socket.end(`${JSON.stringify(refusalOf(null, { code: "execution-ended", message: "this execution has ended" }))}\n`);
		await Promise.all([...execution.modelCalls, ...execution.calls]);
		write({
			execution: execution.id,
			span: execution.span,
			parent: execution.claimedParent,
			kind: "execution",
			name: "execution",
			start: execution.startedAt,
			end: now().toISOString(),
			status: "ok",
			attrs: {
				socket: execution.capability,
				fork: execution.fork,
				program: execution.program,
				source: execution.source,
				endedBy,
				spendUsd: options.ai?.spentOn(execution.id) ?? 0,
				...execution.usage,
			},
		});
	};

	const answerRuntime = async (request: RuntimeRequest): Promise<Answered<RuntimeResults>> => {
		const { id } = request;

		switch (request.kind) {
			case "fork.answer":
				return { response: { id, ok: true, result: { answered: forks.answer(request) } }, kind: "event", name: request.kind, status: "ok", attrs: { fork: request.fork } };
			case "control.pause": {
				const held = (await control.pause())?.id ?? null;

				return { response: { id, ok: true, result: { held } }, kind: "event", name: request.kind, status: "ok", attrs: { held } };
			}

			case "control.resume": {
				const held = control.resume()?.id ?? null;

				return { response: { id, ok: true, result: { held } }, kind: "event", name: request.kind, status: "ok", attrs: { held } };
			}

			case "control.close":
				await control.close();

				return { response: { id, ok: true, result: { closed: true } }, kind: "event", name: request.kind, status: "ok", attrs: {} };

			case "trace.write": {
				const { line } = request;

				if (!reserveLog(JSON.stringify(line))) return refused(id, { code: "quota", message: "the run log record or text limit was reached" }, request.kind);

				// SAFETY: the line was parsed from JSON, so its attributes are JSON.
				return {
					response: { id, ok: true, result: { span: line.span } },
					kind: line.kind,
					name: line.name,
					status: line.status,
					attrs: {},
					line: { ...line, attrs: line.attrs as Record<string, Json> },
				};
			}
		}
	};

	const onRuntimeLine = async (line: string): Promise<string> => {
		const start = now().toISOString();
		const request = parseRuntimeRequest(line);
		const answered = request.isOk() ? await answerRuntime(request.value) : refused<RuntimeResults>(request.error.id, refusalFields(request.error), "request");

		const traced = write(
			answered.line ?? { execution: null, span: spanId(), parent: null, kind: answered.kind, name: answered.name, start, end: now().toISOString(), status: answered.status, attrs: answered.attrs },
		);

		const response = traced || answered.line === undefined ? answered.response : refusalOf(answered.response.id, { code: "trace-failed", message: "the trace file could not be written" });

		return `${JSON.stringify(response)}\n`;
	};

	/** A program that ends or hangs up lets go of the keys at once. */
	const onSandboxClose = (socket: Socket): void => {
		const execution = connections.get(socket)?.execution;

		if (execution !== null && execution !== undefined) void end(execution, "hung-up");
	};

	/** Traces the refusal of a line too large to read. The line itself is not kept. */
	const traceTooLarge = (execution: Execution | null): void => {
		const at = now().toISOString();

		write({ execution: execution?.id ?? null, span: spanId(), parent: execution?.span ?? null, kind: "event", name: "request", start: at, end: at, status: "refused", attrs: { ...TOO_LARGE } });
	};

	const sandbox = await serve(options.socketPath, 0o666, {
		line: (line, socket) => onSandboxLine(line, socket, "main"),
		tooLarge: (socket) => traceTooLarge(connections.get(socket)?.execution ?? null),
		close: onSandboxClose,
	});

	if (sandbox.isErr()) return Result.err(sandbox.error);

	const fork = await serve(forkSocketPath, 0o666, {
		line: (line, socket) => onSandboxLine(line, socket, "fork"),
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
		bashCalls: {
			start: (span) => {
				bashCalls.set(span, null);
			},
			end: (span) => {
				let last = bashCalls.get(span) ?? null;

				for (const execution of executions.values()) {
					if (execution.claimedParent !== span) continue;

					for (const pending of execution.inFlight.values()) if (last === null || pending.start >= last.start) last = pending;
				}

				bashCalls.delete(span);

				return last;
			},
		},
		recordForkParent: (parent, fork) => {
			forkParents.set(parent, fork);
		},
		stop: once(() =>
			runSteps([
				{
					name: "game events",
					run: async () => {
						const watched = deathWatch?.stop();

						game.events.stop();
						await watched;
					},
				},
				...[...executions.values()].map((execution) => ({ name: `execution ${execution.id}`, run: () => end(execution, "run-end") })),
				{ name: "ended executions", run: async () => void (await Promise.all(endings)) },
				{ name: "game", run: () => game.close() },
				...[sandbox.value, fork.value, runtime.value].map((server) => ({ name: "socket server", run: () => void server.close() })),
				...[options.socketPath, forkSocketPath, options.runtimeSocketPath].map((path) => ({ name: `socket ${path}`, run: () => rmSync(path, { force: true }) })),
			]),
		),
	});
};

const refusalFields = ({ code, message, field }: ProtocolError): Refusal => (field === undefined ? { code, message } : { code, message, field });
