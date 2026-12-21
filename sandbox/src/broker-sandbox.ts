import { present } from "../../mcsdk/src/present.ts";
import type { HelperRead, PlumbingError } from "../../mcsdk/src/public.ts";
import { HEARTBEAT_LIMITS } from "../../mcsdk/src/heartbeat.ts";
import type { BrokerOptions } from "./broker.ts";
import { type Answered, outcomeAttrs, outcomeStatus, refusalOf, refused, requestAttrs } from "./broker-answer.ts";
import type { Connection, Execution, Executions } from "./broker-executions.ts";
import type { Ownership } from "./control.ts";
import type { Forks } from "./fork.ts";
import { ENCODER_BUSY, type Game } from "./game.ts";
import { commandId } from "./bridge/ids.ts";
import { pixelsOf } from "./pixels.ts";
import { FRAMES_OFF_MESSAGE } from "./frames.ts";
import { type JsonSchema, strictSchema } from "./models/structured-output.ts";
import { guiClick, interact } from "./interact.ts";
import type { ActionOutcome, GameAction, Received, Refusal, Response, SandboxRequest, SandboxResults } from "./protocol.ts";

const NO_CONTROL_MESSAGE =
	"this process does not hold control. Each process (each `bun run`) takes control itself with core.takeControl(), and its control ends when the process ends, or when another process takes it";

const noControlRefusal = (preempted: { by: Execution; at: Date } | null, bashOf: (span: string | null) => number | null): Refusal => {
	if (preempted === null) return { code: "no-control", message: NO_CONTROL_MESSAGE };
	const by = preempted.by.program ?? preempted.by.id;
	const at = preempted.at.toISOString();
	const bash = bashOf(preempted.by.claimedParent);
	const from = bash === null ? "" : `bash ${bash}, `;

	return { code: "preempted", message: `control was taken by ${by} (${from}execution ${preempted.by.id}) at ${at}; this program has no control`, by, at };
};

const readOffMessage = (off: HelperRead, on: readonly HelperRead[]): string =>
	`the helper read ${off} is off in this run. A run's helper reads are fixed when the run starts, and nothing inside the run can turn one on. On in this run: ${on.length === 0 ? "none" : on.join(", ")}`;

/** What the fork socket, which forks and task children connect to, refuses: they read the game and observe it, and never move the player away from the main agent's programs, speak for it or start forks of their own. */
const FORK_REFUSED: ReadonlySet<string> = new Set(["control.take", "control.release", "say", "notify", "heartbeat", "heartbeat.list", "heartbeat.cancel", "ai.fork"]);

/** The kinds refused once game input is closed. */
const INPUT_KINDS: ReadonlySet<string> = new Set(["control.take", "say", "move", "look", "aim", "stop", "interact", "gui.click"]);

const ENCODER_BUSY_REFUSAL: Refusal = { code: "busy", message: "the game client's frame encoders are all taken (another program, the viewer or the recorder is reading frames); ask again" };

const CLIENT_GONE: Refusal = { code: "client-gone", message: "the game client has no frame or does not answer" };

/** What the sandbox socket's handlers work with: the broker's options, the game, control, forks and executions, the run's log quota and the clock. */
export type SandboxBroker = {
	readonly options: BrokerOptions;
	readonly game: Game;
	readonly control: Ownership<Execution>;
	readonly forks: Forks;
	readonly executions: Executions;
	readonly reserveLog: (text: string) => boolean;
	readonly now: () => Date;
};

/** One request's place: the broker, the connection it came on and the span its trace line gets. */
type Call = { broker: SandboxBroker; connection: Connection; span: string };

type SandboxKind = SandboxRequest["kind"];

type RequestOf = { [K in SandboxKind]: Received<Extract<SandboxRequest, { kind: K }>> };

/** The kinds a connection may send before it says `hello`. */
type UnboundKind = "ping" | "hello";

type BoundKind = Exclude<SandboxKind, UnboundKind>;

type Answer = Promise<Answered<SandboxResults>>;

const ok = <K extends keyof SandboxResults>(id: string, result: SandboxResults[K]): Response<SandboxResults> => ({ id, ok: true, result });

/** A handler for each kind a connection may send before \`hello\`. */
type UnboundHandlers = { [K in UnboundKind]: (request: RequestOf[K], call: Call) => Answer };

const answerUnbound: UnboundHandlers = {
	ping: async ({ id }) => ({ response: ok<"ping">(id, { pong: true }), kind: "event", name: "ping", status: "ok", attrs: {} }),

	hello: async (request, { broker, connection }) => {
		if (connection.execution !== null) return refused(request.id, { code: "bad-request", message: "this connection said hello already" }, "hello");
		const started = broker.executions.start(request, connection);

		return {
			response: ok<"hello">(request.id, { run: broker.options.run, execution: started.id }),
			kind: "event",
			name: "hello",
			status: "ok",
			attrs: { claimedParent: started.claimedParent, program: started.program },
		};
	},
};

const answerAi = async (request: RequestOf["ai.generate" | "ai.decide"], execution: Execution, { broker }: Call): Answer => {
	const { id } = request;
	const { ai } = broker.options;

	if (ai === undefined) return { ...refused<SandboxResults>(id, { code: "unknown-alias", message: "no model aliases are configured for this run" }, request.kind), kind: "model-call" };
	const calling = ai.call(request, execution.id);

	execution.modelCalls.add(calling);
	const answered = await calling.finally(() => execution.modelCalls.delete(calling));

	return {
		response: answered.result.isOk() ? ok<typeof request.kind>(id, answered.result.value) : refusalOf(id, answered.result.error),
		kind: "model-call",
		name: request.kind,
		status: answered.result.isOk() ? "ok" : "refused",
		attrs: answered.attrs,
	};
};

const answerHeartbeat = async (request: RequestOf["heartbeat" | "heartbeat.list" | "heartbeat.cancel"], _execution: Execution, { broker }: Call): Answer => {
	const { id } = request;
	const { heartbeats } = broker.options;

	if (heartbeats === undefined) return refused(id, { code: "bad-request", message: "this run has no heartbeats" }, request.kind);

	if (request.kind === "heartbeat.list") {
		const pending = heartbeats.list();

		return { response: ok<"heartbeat.list">(id, { heartbeats: pending }), kind: "event", name: request.kind, status: "ok", attrs: { pending: pending.length } };
	}

	if (request.kind === "heartbeat.cancel") {
		if (!heartbeats.cancel(request.heartbeat)) return refused(id, { code: "bad-request", message: `no heartbeat ${request.heartbeat} is pending`, field: "/heartbeat" }, request.kind);

		return { response: ok<"heartbeat.cancel">(id, { cancelled: request.heartbeat }), kind: "event", name: request.kind, status: "ok", attrs: { heartbeat: request.heartbeat } };
	}

	const every = request.every === true;
	const note = request.note ?? null;
	const set = heartbeats.set({ ms: request.ms, every, note });

	if (set.isErr())
		return refused(
			id,
			set.error === "full"
				? { code: "busy", message: `at most ${HEARTBEAT_LIMITS.pending} heartbeats are pending at once; cancel one first` }
				: { code: "bad-request", message: "the run is over: no heartbeat fires after it" },
			request.kind,
		);

	return { response: ok<"heartbeat">(id, set.value), kind: "event", name: request.kind, status: "ok", attrs: { id: set.value.id, ms: request.ms, every, note } };
};

/** Sends a game action for `execution`, which holds control. */
const act = async (request: GameAction, execution: Execution, { game, control }: SandboxBroker): Promise<ActionOutcome> => {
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

/** An input the stack lost sight of, or one the client could not apply before its deadline: both come with load, not from what the program asked. */
const stackFailed = (error: PlumbingError): boolean => error.kind === "ApplicationUnknown" || (error.kind === "Busy" && error.reason === "expired");

const answerGameAction = async (request: Received<GameAction>, execution: Execution, { broker }: Call): Answer => {
	const { control, game, executions } = broker;

	if (!control.holds(execution)) return refused(request.id, noControlRefusal(control.preemptedBy(execution), executions.bashIdOf), request.kind);
	const outcome = await act(request, execution, broker);

	const answered: Answered<SandboxResults> = {
		response: ok<GameAction["kind"]>(request.id, outcome),
		kind: "game-action",
		name: request.kind,
		status: outcomeStatus(outcome),
		attrs: { ...requestAttrs(request), ...outcomeAttrs(outcome) },
	};

	if (outcome.ok) answered.latency = game.latency(commandId(outcome.value.command));
	else if (stackFailed(outcome.error)) answered.ownLimit = true;

	return answered;
};

const answerObserve = async (request: RequestOf["observe"], _execution: Execution, { broker }: Call): Answer => {
	const { id } = request;
	const { options, game } = broker;
	const offIndex = (request.reads ?? []).findIndex((read) => !options.reads?.includes(read));
	const off = request.reads?.[offIndex];

	if (off !== undefined) return refused(id, { code: "read-off", message: readOffMessage(off, options.reads ?? []), field: `/reads/${offIndex}` }, "observe");

	if (request.pixels === true && !game.frames) return refused(id, { code: "frames-off", message: FRAMES_OFF_MESSAGE, field: "/pixels" }, "observe");
	const observation = await game.observeOrBusy(request.reads, request.pixels !== false);

	if (observation === ENCODER_BUSY) return { ...refused(id, ENCODER_BUSY_REFUSAL, "observe"), ownLimit: true };

	if (observation === null) return refused(id, CLIENT_GONE, "observe");

	options.images?.remember(observation);
	options.ai?.observe(observation);
	const pixels = request.pixels === true && observation.png !== undefined ? pixelsOf(observation.png) : undefined;

	if (pixels === null) return refused(id, { code: "client-gone", message: "the game client's frame is not a PNG the broker can decode" }, "observe");

	const capturedAt = game.fromBridge(Date.parse(observation.capturedAt));

	return {
		response: ok<"observe">(id, pixels === undefined ? observation : { ...observation, pixels }),
		kind: "observation",
		name: "observe",
		status: "ok",
		attrs: { ...requestAttrs(request), frame: observation.frame, frameCapturedAt: capturedAt },
	};
};

/** A handler for each kind an execution sends after `hello`, so that a kind without one does not compile. */
type BoundHandlers = { [K in BoundKind]: (request: RequestOf[K], execution: Execution, call: Call) => Answer };

const answerBound: BoundHandlers = {
	"ai.fork": async (request, execution, { broker, span }) => {
		const { id } = request;
		// SAFETY: the broker parsed the request from one JSON line, so its schema is JSON.
		const schema = request.schema as JsonSchema | undefined;
		const strict = schema === undefined ? undefined : strictSchema(schema);

		if (strict?.isErr())
			return refused(id, { code: "bad-request", message: `the schema at /schema${strict.error.pointer}: ${strict.error.message}`, field: `/schema${strict.error.pointer}` }, request.kind);
		const slot = broker.options.ai?.reserveFork(execution.id);

		if (slot?.isErr()) return refused(id, slot.error, request.kind);

		const answered = await broker.forks.start({ fork: span, parent: span, execution: execution.id, task: request.task, tools: request.tools, schema: strict?.unwrap() }).finally(() => {
			if (slot?.isOk()) slot.value();
		});

		return {
			response: answered.isOk() ? ok<"ai.fork">(id, answered.value) : refusalOf(id, answered.error),
			kind: "model-call",
			name: request.kind,
			status: answered.isOk() ? "ok" : "refused",
			attrs: { fork: span },
		};
	},

	"ai.generate": answerAi,
	"ai.decide": answerAi,

	"events.read": async (request, _execution, { broker: { game } }) => {
		if (request.cursor !== null && request.cursor > game.events.cursor) return refused(request.id, { code: "bad-request", message: "cursor is past the journal head", field: "/cursor" }, request.kind);
		const batch = await game.events.read(request.cursor, request.waitMs ?? 0);

		return { response: ok<"events.read">(request.id, batch), kind: "event", name: request.kind, status: "ok", attrs: { cursor: request.cursor, next: batch.cursor, count: batch.events.length } };
	},

	log: async (request, _execution, { broker, span }) => {
		if (!broker.reserveLog(JSON.stringify({ level: request.level ?? "info", event: request.event, fields: request.fields ?? {} })))
			return refused(request.id, { code: "quota", message: "the run log record or text limit was reached" }, request.kind);

		return { response: ok<"log">(request.id, { span }), kind: "log", name: request.event, status: "ok", attrs: { ...request.fields, level: request.level ?? "info" } };
	},

	observe: answerObserve,

	state: async (request, _execution, { broker: { game, options } }) => {
		const dump = await game.stateOrBusy(options.reads ?? []);

		if (dump === ENCODER_BUSY) return { ...refused(request.id, ENCODER_BUSY_REFUSAL, "state"), ownLimit: true };

		if (dump === null) return refused(request.id, CLIENT_GONE, "state");

		return { response: ok<"state">(request.id, dump), kind: "observation", name: "state", status: "ok", attrs: { request: request.id } };
	},

	settled: async (request, _execution, { broker: { game } }) => {
		const outcome = await game.settled(request.command);

		return {
			response: ok<"settled">(request.id, outcome),
			kind: "event",
			name: request.kind,
			status: outcome.ok ? "ok" : "error",
			attrs: { command: request.command, ...(outcome.ok ? outcome.value : { error: outcome.error.kind }) },
		};
	},

	"control.status": async (request, execution, { broker: { control } }) => ({
		response: ok<"control.status">(request.id, { held: control.holds(execution) }),
		kind: "event",
		name: request.kind,
		status: "ok",
		attrs: {},
	}),

	"control.take": async (request, execution, { broker: { control, now } }) => {
		const previous = (await control.grant(execution, now()))?.id ?? null;

		return { response: ok<"control.take">(request.id, { held: control.holds(execution) }), kind: "event", name: request.kind, status: "ok", attrs: { previous } };
	},

	"control.release": async (request, execution, { broker: { control } }) => {
		const released = await control.revoke(execution);

		return { response: ok<"control.release">(request.id, { held: false }), kind: "event", name: request.kind, status: "ok", attrs: { released } };
	},

	say: async (request, execution, { broker: { game, control } }) => {
		if (control.paused) return refused(request.id, { code: "no-control", message: "the run is paused: no chat is sent until it resumes" }, request.kind);
		const outcome = await game.say(`${execution.id}.say${++execution.said}`, request.text);

		return {
			response: ok<"say">(request.id, outcome),
			kind: "game-action",
			name: request.kind,
			status: outcomeStatus(outcome),
			attrs: { request: request.id, text: request.text, ...outcomeAttrs(outcome) },
		};
	},

	notify: async (request, execution, { broker: { game } }) => {
		game.events.append(present({ kind: "note", execution: execution.id, program: execution.program ?? undefined, text: request.text }));
		const seq = game.events.cursor;

		return { response: ok<"notify">(request.id, { seq }), kind: "event", name: request.kind, status: "ok", attrs: { seq, text: request.text } };
	},

	heartbeat: answerHeartbeat,
	"heartbeat.list": answerHeartbeat,
	"heartbeat.cancel": answerHeartbeat,

	papercut: async (request, execution, { broker: { options, control }, span }) => {
		const { id: _id, kind: _kind, sentAt: _sentAt, ...report } = request;

		options.papercut(report, { execution: execution.id, span, phase: control.closed ? "post-run" : "play" }, { parent: execution.claimedParent });

		return { response: ok<"papercut">(request.id, { recorded: true }), kind: "papercut", name: request.kind, status: "ok", attrs: { summary: request.summary } };
	},

	move: answerGameAction,
	look: answerGameAction,
	aim: answerGameAction,
	stop: answerGameAction,
	interact: answerGameAction,
	"gui.click": answerGameAction,
};

const isUnbound = (request: Received<SandboxRequest>): request is RequestOf[UnboundKind] => request.kind === "ping" || request.kind === "hello";

const dispatchUnbound = <K extends UnboundKind>(kind: K, request: RequestOf[K], call: Call): Answer => answerUnbound[kind](request, call);

const dispatchBound = <K extends BoundKind>(kind: K, request: RequestOf[K], execution: Execution, call: Call): Answer => answerBound[kind](request, execution, call);

/** The answer to one request of `connection`. `span` is the span its trace line gets. */
export const answerSandbox = async (request: Received<SandboxRequest>, broker: SandboxBroker, connection: Connection, span: string): Answer => {
	const call: Call = { broker, connection, span };

	if (isUnbound(request)) return dispatchUnbound(request.kind, request, call);
	const { execution } = connection;

	if (execution === null) return refused(request.id, { code: "not-bound", message: "send hello first" }, request.kind);

	if (connection.capability === "fork" && FORK_REFUSED.has(request.kind))
		return refused(request.id, { code: "no-control", message: "this socket cannot control the player, send chat, start a fork, or notify or wake the main conversation" }, request.kind);

	if (broker.control.closed && INPUT_KINDS.has(request.kind)) return refused(request.id, { code: "no-control", message: "the run is over: game input is closed" }, request.kind);

	return dispatchBound(request.kind, request, execution, call);
};
