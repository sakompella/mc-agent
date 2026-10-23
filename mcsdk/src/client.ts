import { createConnection, type Socket } from "node:net";
import type { ActionSummary } from "./execution.ts";
import { aiMembers, type AiRequest } from "./ai.ts";
import { type InteractCore, type InteractRequest, interactCore } from "./interact.ts";
import { createEvents, createWaitFor, type Events, type EventsArgs, type WaitFor } from "./events.ts";
import type { Applied, ControlStatus, HelperRead, LookArgs, MoveArgs, Observation, ObserveArgs, Outcome, PlumbingError } from "./types.ts";

/** The broker protocol this SDK speaks. */
const PROTOCOL = 1;

type Refusal = { code: string; message: string; field?: string };

/** Every request this SDK sends, without its id. */
type Request = AiRequest | ({ kind: "events.read" } & EventsArgs) | { kind: "hello"; token: string } | ({ kind: "observe" } & ObserveArgs) | ({ kind: "move" } & MoveArgs) | ({ kind: "look" } & LookArgs) | { kind: "say"; text: string } | { kind: "stop" } | InteractRequest | { kind: "control.status" };

type GameAction = Extract<Request, { kind: "move" | "look" | "say" | "stop" | "interact" | "gui.click" }>;

type Answer = { id: string; ok: true; result: unknown } | { id: string | null; ok: false; error: Refusal };

export type Core = InteractCore & {
	readonly events: Events;
	/** The newest frame, the open screen and its title, the HUD, and an open menu's slots and carried stack. A helper read in `reads` that the run has off is `ReadOff`. */
	observe(args?: ObserveArgs): Promise<Outcome<Observation>>;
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

export type Mcsdk = { readonly core: Core; readonly waitFor: WaitFor } & ReturnType<typeof aiMembers>;

const inFlight = new WeakMap<Mcsdk, Map<number, { request: GameAction; since: number }>>();

/** The game actions of `sdk` that have not resolved yet. For the REPL worker, which reports them with each evaluation. */
export const actionsInFlight = (sdk: Mcsdk): ActionSummary[] =>
	[...(inFlight.get(sdk)?.values() ?? [])].map(({ request: { kind, ...args }, since }) => ({ kind, args, runningMs: Math.round(performance.now() - since) }));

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
 * The SDK over one connection to the broker at `socketPath`, bound to the execution whose one-use `token` it sends in `hello`.
 * The connection opens on the first call and holds the process open only while a call waits.
 * A broker that cannot be reached, that hangs up before `hello` is answered, or that refuses `hello` (the execution ended or its token is spent) leaves a closed socket, so that call and every later one is `ClientGone`, as after an execution ends.
 */
export const connect = (socketPath: string, token: string): Mcsdk => {
	const waiting = new Map<string, (answer: Answer) => void>();
	const acting = new Map<number, { request: GameAction; since: number }>();
	let sent = 0;
	let acts = 0;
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

	const call = async (request: Request, reads: readonly HelperRead[] = []): Promise<{ ok: true; result: unknown } | { ok: false; error: PlumbingError }> => {
		opened ??= open();
		const answer = await exchange(await opened, request);

		return answer.ok ? answer : { ok: false, error: plumbingErrorOf(answer.error, reads) };
	};

	const act = async (request: GameAction): Promise<Outcome<Applied>> => {
		const key = ++acts;

		acting.set(key, { request, since: performance.now() });
		const answer = await call(request).finally(() => acting.delete(key));

		// SAFETY: the broker answers every game action with an `Outcome<Applied>`, and `hello` checked it speaks this protocol.
		return answer.ok ? (answer.result as Outcome<Applied>) : answer;
	};

	const events = createEvents(call);

	const core: Core = {
		events,
		observe: async (args = {}) => {
			const answer = await call({ kind: "observe", ...args }, args.reads ?? []);

			// SAFETY: the broker answers `observe` with an `Observation`, and `hello` checked it speaks this protocol.
			return answer.ok ? { ok: true, value: answer.result as Observation } : answer;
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

	const sdk: Mcsdk = Object.freeze({
		core: Object.freeze(core),
		waitFor: createWaitFor(events, core.observe),
		...aiMembers(async (request) => {
			opened ??= open();

			return exchange(await opened, request);
		}),
	});

	inFlight.set(sdk, acting);

	return sdk;
};
