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
const PROTOCOL = 2;

type Refusal = { code: string; message: string; field?: string };

/** Every request this SDK sends, without its id. */
type Request = LogRequest | ForkRequest | AiRequest | ({ kind: "events.read" } & EventsArgs) | ({ kind: "hello"; protocol: number } & Hello) | ({ kind: "observe" } & ObserveArgs) | ({ kind: "move" } & MoveArgs) | ({ kind: "look" } & LookArgs) | { kind: "say"; text: string } | ({ kind: "papercut" } & Papercut) | { kind: "stop" } | InteractRequest | { kind: "control.status" | "control.take" | "control.release" };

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
	/** Sends one chat message as the player. Chat holds no key, so it needs no control. */
	say(text: string): Promise<Outcome<Applied>>;
	/** Ends this program's hold and look at once, and resolves when the keys are released. */
	stop(): Promise<Outcome<Applied>>;
	/** Takes control of the player from whoever holds it; the newest taker holds it. The old holder's input in flight is refused and its keys released. `held` is false only while the run is paused; control comes back when the pause ends. */
	takeControl(): Promise<Outcome<ControlStatus>>;
	/** Lets go of control, if this program holds it: its input in flight ends and its keys are released, and no one holds control. Ending the program does the same. */
	releaseControl(): Promise<Outcome<ControlStatus>>;
	readonly control: {
		/** Whether this program holds control. Only the holder's game actions are sent; the others are `NoControl`. */
		status(): Promise<Outcome<ControlStatus>>;
	};
};

/** A papercut report: what got in the way in the SDK or the harness (at most 500 characters), what was expected and what happened (at most 4000 each), and how to see it again (at most 8000). */
export type Papercut = { summary: string; expected: string; happened: string; reproduce?: string };

export type Mcsdk = { readonly log: Log; readonly core: Core; readonly waitFor: WaitFor } & ReturnType<typeof aiMembers> & { readonly reflex: ReturnType<typeof reflexMember>; readonly mind: ReturnType<typeof mindMember> };

/** What an execution says of itself in `hello`: the span it hangs under, and the path and source of the program it runs. */
export type Hello = { parent?: string; program?: { path: string; source: string | null } };

/** Which connection a call goes over, and what that connection says in `hello` when it opens. A program has one; the REPL worker one per evaluation. */
export type Scope = { key: string; hello: () => Hello };

const replHooks = new WeakMap<Mcsdk, { inFlight: () => ActionSummary[]; release: (key: string) => Promise<void> }>();

/** The game actions of `sdk` that have not resolved yet, of the execution it acts as now. For the REPL worker, which reports them with each evaluation. */
export const actionsInFlight = (sdk: Mcsdk): ActionSummary[] => replHooks.get(sdk)?.inFlight() ?? [];

/** Lets go of control on the connection `key` names, if it is open, and resolves once the broker answered. For the REPL worker, when an evaluation is done with or abandoned. */
export const releaseFor = (sdk: Mcsdk, key: string): Promise<void> => replHooks.get(sdk)?.release(key) ?? Promise.resolve();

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
 * One execution's connection to the broker at `socketPath`: the broker makes the execution when the connection says `hello`, and ends it when the connection closes.
 * It opens on the first exchange and holds the process open only while an exchange waits.
 * A broker that cannot be reached or that hangs up leaves a closed socket, so that exchange and every later one is `client-gone`. A broker that refuses `hello` speaks another protocol, and every exchange throws.
 */
const brokerConnection = (socketPath: string, hello: () => Hello) => {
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
				const said = await exchange(socket, { kind: "hello", protocol: PROTOCOL, ...hello() });

				if (said.ok) return ready(socket);
				socket.destroy();

				if (said.error.code === "client-gone") return ready(socket);
				refuse(new Error(`mcsdk speaks broker protocol ${PROTOCOL}; the broker refused hello: ${said.error.message}`));
			});
		});

	return {
		exchange: async (request: Request): Promise<Answer> => exchange(await (opened ??= open()), request),
		/** The exchange over the connection if it was opened; none otherwise, so it opens no execution. */
		exchangeIfOpen: async (request: Request): Promise<Answer | null> => (opened === null ? null : exchange(await opened, request)),
		acting: new Map<number, { request: GameAction; since: number }>(),
	};
};

/**
 * The SDK over the broker at `socketPath`. Each call goes over the connection `scope()` names when the call is made, so it acts as that connection's execution.
 * A program has one scope. The REPL worker names the evaluation a call comes from, so code left running from an earlier evaluation acts as that evaluation's execution.
 */
export const connectAs = (socketPath: string, scope: () => Scope): Mcsdk => {
	const connections = new Map<string, ReturnType<typeof brokerConnection>>();
	let acts = 0;

	const current = (): ReturnType<typeof brokerConnection> => {
		const { key, hello } = scope();
		const known = connections.get(key);

		if (known !== undefined) return known;
		const opened = brokerConnection(socketPath, hello);

		connections.set(key, opened);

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

	const controlCall = async (kind: "control.status" | "control.take" | "control.release"): Promise<Outcome<ControlStatus>> => {
		const answer = await call({ kind });

		// SAFETY: the broker answers each control request with a `ControlStatus`, and `hello` checked it speaks this protocol.
		return answer.ok ? { ok: true, value: answer.result as ControlStatus } : answer;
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
		takeControl: () => controlCall("control.take"),
		releaseControl: () => controlCall("control.release"),
		control: Object.freeze({ status: () => controlCall("control.status") }),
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

	replHooks.set(sdk, {
		inFlight: () => [...(connections.get(scope().key)?.acting.values() ?? [])].map(({ request: { kind, ...args }, since }) => ({ kind, args, runningMs: Math.round(performance.now() - since) })),
		release: async (key) => void (await connections.get(key)?.exchangeIfOpen({ kind: "control.release" })),
	});

	return sdk;
};

/** Files a papercut report over a connection of its own, which says `hello` in its `hello`. For the `papercut` command; not part of `mcsdk`. */
export const filePapercut = async (socketPath: string, hello: Hello, report: Papercut): Promise<Outcome<{ recorded: true }>> => {
	const answer = await brokerConnection(socketPath, () => hello).exchange({ kind: "papercut", ...report });

	// SAFETY: the broker answers a papercut with `{ recorded: true }`, and `hello` checked it speaks this protocol.
	return answer.ok ? { ok: true, value: answer.result as { recorded: true } } : { ok: false, error: plumbingErrorOf(answer.error, []) };
};

/** The SDK as one execution, which says `hello` in its `hello`. */
export const connect = (socketPath: string, hello: Hello = {}): Mcsdk => connectAs(socketPath, () => ({ key: "", hello: () => hello }));
