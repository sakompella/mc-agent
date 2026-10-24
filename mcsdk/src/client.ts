import { logMember, type Log, type LogRequest } from "./log.ts";
import { mindMember, type ForkRequest } from "./mind.ts";
import { reflexMember } from "./reflex.ts";
import { createConnection, type Socket } from "node:net";
import type { ActionSummary } from "./execution.ts";
import { aiMembers, type AiRequest } from "./ai.ts";
import { type InteractCore, type InteractRequest, interactCore } from "./interact.ts";
import { createEvents, createWaitFor, type Events, type EventsArgs, type WaitFor } from "./events.ts";
import type { Applied, ControlStatus, HelperRead, LookArgs, MoveArgs, Observation, ObservationFor, ObserveArgs, Outcome, PlumbingError } from "./types.ts";

/** The broker protocol this SDK speaks. */
const PROTOCOL = 1;

type Refusal = { code: string; message: string; field?: string };

/** Every request this SDK sends, without its id. */
type Request = LogRequest | ForkRequest | AiRequest | ({ kind: "events.read" } & EventsArgs) | { kind: "hello"; token: string } | ({ kind: "observe" } & ObserveArgs) | ({ kind: "move" } & MoveArgs) | ({ kind: "look" } & LookArgs) | { kind: "say"; text: string } | { kind: "stop" } | InteractRequest | { kind: "control.status" };

type GameAction = Extract<Request, { kind: "move" | "look" | "say" | "stop" | "interact" | "gui.click" }>;

/** An observation as the broker sends it: the pixels' bytes are base64. */
export type WireObservation = Observation & { pixels?: { width: number; height: number; rgba: string } };

type Answer = { id: string; ok: true; result: unknown } | { id: string | null; ok: false; error: Refusal };

export type Core = InteractCore & {
	readonly events: Events;
	/** The newest frame, the open screen and its title, the HUD, and an open menu's slots and carried stack, and with `pixels: true` the frame's pixels. A helper read in `reads` that the run has off is `ReadOff`. */
	observe<A extends ObserveArgs = ObserveArgs>(args?: A): Promise<Outcome<ObservationFor<A>>>;
	/** Holds the keys for `durationMs` and resolves when the hold ends, with how it ended. */
	move(args: MoveArgs): Promise<Outcome<Applied>>;
	/** Turns the camera by relative degrees and resolves when the client applied the turn. */
	look(args: LookArgs): Promise<Outcome<Applied>>;
	/** Sends one chat message as the player. */
	say(text: string): Promise<Outcome<Applied>>;
	/** Ends this program's hold and look at once, and resolves when the keys are released. */
	stop(): Promise<Outcome<Applied>>;
	readonly control: {
		/** Whether this program holds control. Only the holder's game actions are sent; the others are `NoControl`. */
		status(): Promise<Outcome<ControlStatus>>;
	};
};

export type Mcsdk = { readonly log: Log; readonly core: Core; readonly waitFor: WaitFor } & ReturnType<typeof aiMembers> & { readonly reflex: ReturnType<typeof reflexMember>; readonly mind: ReturnType<typeof mindMember> };

const inFlight = new WeakMap<Mcsdk, () => ActionSummary[]>();

/** The game actions of `sdk` that have not resolved yet, of the execution it acts as now. For the REPL worker, which reports them with each evaluation. */
export const actionsInFlight = (sdk: Mcsdk): ActionSummary[] => inFlight.get(sdk)?.() ?? [];

/** The plumbing error a refusal stands for. A refusal no correct SDK call can get is a bug here, so it throws. */
const plumbingErrorOf = (refusal: Refusal, reads: readonly HelperRead[]): PlumbingError => {
	const field = (refusal.field ?? "").replace(/^\//, "");

	switch (refusal.code) {
		case "bad-request":
			return { kind: "BadArgument", phase: "validation", field, message: refusal.message };
		case "read-off": {
			const read = reads[Number(field.split("/")[1])];

			if (read === undefined) throw new Error(`mcsdk: the broker refused a read this call did not ask for: ${refusal.field}`);

			return { kind: "ReadOff", phase: "validation", read };
		}

		case "no-control":
			return { kind: "NoControl", phase: "ownership" };
		case "client-gone":
			return { kind: "ClientGone", phase: "dispatch" };
		case "execution-ended":
			return { kind: "Cancelled", phase: "ownership", reason: "control-lost" };
		default:
			throw new Error(`mcsdk: the broker refused a request: ${refusal.code}: ${refusal.message}`);
	}
};

/**
 * One execution's connection to the broker at `socketPath`, bound by the one-use `token` it sends in `hello`.
 * It opens on the first exchange and holds the process open only while an exchange waits.
 * A broker that cannot be reached, that hangs up before `hello` is answered, or that refuses `hello` (the execution ended or its token is spent) leaves a closed socket, so that exchange and every later one is `client-gone`, as after an execution ends.
 */
const brokerConnection = (socketPath: string, token: string) => {
	const waiting = new Map<string, (answer: Answer) => void>();
	let sent = 0;
	let opened: Promise<Socket> | null = null;

	const hangUp = (): void => {
		for (const [id, settle] of waiting) settle({ id, ok: false, error: { code: "client-gone", message: "the broker connection closed" } });
		waiting.clear();
	};

	const exchange = (socket: Socket, request: Request): Promise<Answer> => {
		const id = `r${++sent}`;

		if (socket.destroyed) return Promise.resolve({ id, ok: false, error: { code: "client-gone", message: "the broker connection closed" } });
		socket.ref();

		return new Promise<Answer>((settle) => {
			waiting.set(id, (answer) => {
				waiting.delete(id);

				if (waiting.size === 0) socket.unref();
				settle(answer);
			});
			socket.write(`${JSON.stringify({ ...request, id })}\n`);
		});
	};

	const open = (): Promise<Socket> =>
		new Promise((ready, refuse) => {
			const socket = createConnection(socketPath);
			let pending = "";

			socket.setEncoding("utf8");
			socket.on("data", (chunk: string) => {
				const lines = (pending + chunk).split("\n");

				pending = lines.pop() ?? "";

				for (const line of lines.filter((l) => l !== "")) {
					const answer: Answer = JSON.parse(line);

					if (answer.id !== null) waiting.get(answer.id)?.(answer);
				}
			});
			socket.on("close", hangUp);
			socket.on("error", () => ready(socket));
			socket.on("connect", async () => {
				const hello = await exchange(socket, { kind: "hello", token });

				if (!hello.ok) {
					socket.destroy();

					return ready(socket);
				}

				// SAFETY: the broker answers `hello` with its run, the execution and its protocol version.
				const { protocol } = hello.result as { protocol: number };

				if (protocol !== PROTOCOL) return refuse(new Error(`mcsdk speaks broker protocol ${PROTOCOL}, the broker ${protocol}`));
				ready(socket);
			});
		});

	return {
		exchange: async (request: Request): Promise<Answer> => exchange(await (opened ??= open()), request),
		acting: new Map<number, { request: GameAction; since: number }>(),
	};
};

/**
 * The SDK over the broker at `socketPath`. Each call acts as the execution whose token `token()` names when the call is made, over that execution's own connection.
 * A job's token is fixed. The REPL worker names the token of the evaluation a call comes from, so code left running from an earlier evaluation acts as that evaluation's execution, which no longer holds control.
 */
export const connectAs = (socketPath: string, token: () => string): Mcsdk => {
	const connections = new Map<string, ReturnType<typeof brokerConnection>>();
	let acts = 0;

	const current = (): ReturnType<typeof brokerConnection> => {
		const named = token();
		const known = connections.get(named);

		if (known !== undefined) return known;
		const opened = brokerConnection(socketPath, named);

		connections.set(named, opened);

		return opened;
	};

	const call = async (request: Request, reads: readonly HelperRead[] = []): Promise<{ ok: true; result: unknown } | { ok: false; error: PlumbingError }> => {
		const answer = await current().exchange(request);

		return answer.ok ? answer : { ok: false, error: plumbingErrorOf(answer.error, reads) };
	};

	const act = async (request: GameAction): Promise<Outcome<Applied>> => {
		const { acting } = current();
		const key = ++acts;

		acting.set(key, { request, since: performance.now() });
		const answer = await call(request).finally(() => acting.delete(key));

		// SAFETY: the broker answers every game action with an `Outcome<Applied>`, and `hello` checked it speaks this protocol.
		return answer.ok ? (answer.result as Outcome<Applied>) : answer;
	};

	const events = createEvents(call);

	const core: Core = {
		events,
		observe: async <A extends ObserveArgs = ObserveArgs>(args?: A): Promise<Outcome<ObservationFor<A>>> => {
			const answer = await call({ kind: "observe", ...args }, args?.reads ?? []);

			if (!answer.ok) return answer;
			// SAFETY: the broker answers `observe` with a `WireObservation` that has `pixels` exactly when asked, and `hello` checked it speaks this protocol.
			const { pixels, ...observation } = answer.result as WireObservation;
			const value = pixels === undefined ? observation : { ...observation, pixels: { width: pixels.width, height: pixels.height, rgba: new Uint8Array(Buffer.from(pixels.rgba, "base64")) } };

			// SAFETY: see above; `value` has `pixels` exactly when `args` asked for them.
			return { ok: true, value: value as ObservationFor<A> };
		},
		move: (args) => act({ kind: "move", ...args }),
		look: (args) => act({ kind: "look", ...args }),
		say: (text) => act({ kind: "say", text }),
		stop: () => act({ kind: "stop" }),
		...interactCore(act),
		control: Object.freeze({
			status: async (): Promise<Outcome<ControlStatus>> => {
				const answer = await call({ kind: "control.status" });

				// SAFETY: the broker answers `control.status` with a `ControlStatus`, and `hello` checked it speaks this protocol.
				return answer.ok ? { ok: true, value: answer.result as ControlStatus } : answer;
			},
		}),
	};

	const ai = aiMembers((request) => current().exchange(request));

	const sdk: Mcsdk = Object.freeze({
		core: Object.freeze(core),
		log: logMember((request) => current().exchange(request)),
		waitFor: createWaitFor(events, core.observe),
		...ai,
		reflex: Object.freeze(reflexMember(core, ai.decision)),
		mind: mindMember((request) => current().exchange(request)),
	});

	inFlight.set(sdk, () => [...(connections.get(token())?.acting.values() ?? [])].map(({ request: { kind, ...args }, since }) => ({ kind, args, runningMs: Math.round(performance.now() - since) })));

	return sdk;
};

/** The SDK as the one execution whose token is `token`. */
export const connect = (socketPath: string, token: string): Mcsdk => connectAs(socketPath, () => token);
