import "./result-display.ts";
import { logMember } from "./log.ts";
import { botMember } from "./bot.ts";
import { reflexMember } from "./reflex.ts";
import { createConnection, type Socket } from "node:net";
import { Result } from "better-result";
import { aiMember } from "./ai.ts";
import { interactCore } from "./interact.ts";
import type { Mcsdk, Core, Applied, ControlStatus, Held, HelperRead, ObservationFor, ObserveArgs, Outcome, StateDump, Settled, TakeControlOptions } from "./public.ts";
import type { BrokerRequest, BrokerRequests, Hello, Papercut, WireObservation, WireOutcome } from "./public-broker.ts";
import { takeTargetChanges } from "./crosshair-target.ts";
import { createEvents, createWaitFor } from "./events.ts";
import { refusalError, type Refusal } from "./refusal.ts";

export type { Hello, Papercut, WireObservation, WireOutcome } from "./public-broker.ts";

type GameAction = Extract<BrokerRequest, { kind: "move" | "look" | "aim" | "say" | "stop" | "interact" | "gui.click" }>;

type Answer = { id: string; ok: true; result: unknown } | { id: string | null; ok: false; error: Refusal };

/**
 * One execution's connection to the broker at `socketPath`: the broker makes the execution when the connection says `hello`, and ends it when the connection closes.
 * It opens on the first exchange and holds the process open only while an exchange waits, unless that exchange is `idle`, one that waits for an event nobody needs, or its `unneeded`
 * resolved, after which nobody does.
 * A broker that cannot be reached or that hangs up leaves a closed socket, so that exchange and every later one is `client-gone`; the exchanges waiting when the broker hangs up after a refusal that names no request (a line too large) get that refusal. A broker that refuses `hello` makes every exchange throw. The broker and the SDK come from one checkout (the runtime copies the SDK into each run), so they speak the same requests.
 */
const brokerConnection = (socketPath: string, hello: () => Hello) => {
	const waiting = new Map<string, (answer: Answer) => void>();
	const holding = new Set<string>();
	let sent = 0;
	let opened: Promise<Socket> | null = null;
	/** The broker's refusal of a line too large to read, which names no request since the broker never read its id; it closes the connection after it, and the line is one of those still waiting. An ended execution's last line names none either, and its waiters stay `client-gone`. */
	let closedWith: Refusal | null = null;

	const hangUp = (): void => {
		for (const [id, settle] of waiting) settle({ id, ok: false, error: closedWith ?? { code: "client-gone", message: "the broker connection closed" } });
		waiting.clear();
		holding.clear();
	};

	const letGo = (socket: Socket, id: string): void => {
		holding.delete(id);

		if (holding.size === 0) socket.unref();
	};

	const exchange = (socket: Socket, request: BrokerRequest, idle = false, unneeded?: Promise<unknown>): Promise<Answer> => {
		const id = `r${++sent}`;

		if (socket.destroyed) return Promise.resolve({ id, ok: false, error: { code: "client-gone", message: "the broker connection closed" } });

		if (!idle) {
			holding.add(id);
			socket.ref();
			void unneeded?.then(() => letGo(socket, id));
		}

		return new Promise<Answer>((settle) => {
			waiting.set(id, (answer) => {
				waiting.delete(id);
				letGo(socket, id);
				settle(answer);
			});
			socket.write(`${JSON.stringify({ ...request, id, sentAt: Date.now() })}\n`);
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
					else if (!answer.ok && answer.error.code === "too-large") closedWith = answer.error;
				}
			});
			socket.on("close", hangUp);
			socket.on("error", () => ready(socket));
			socket.on("connect", async () => {
				const said = await exchange(socket, { kind: "hello", ...hello() });

				if (said.ok) return ready(socket);
				socket.destroy();

				if (said.error.code === "client-gone") return ready(socket);
				refuse(new Error(`the broker refused hello: ${said.error.message}`));
			});
		});

	return {
		exchange: async (request: BrokerRequest, idle = false, unneeded?: Promise<unknown>): Promise<Answer> => {
			const answer = await exchange(await (opened ??= open()), request, idle, unneeded);

			if (request.kind === "observe" && answer.ok) {
				// SAFETY: the broker answers `observe` with a `WireObservation`.
				takeTargetChanges(answer.result as WireObservation);
			}

			return answer;
		},
	};
};

/** The SDK as one execution over the broker at `socketPath`, which says `hello()` in its `hello` when its connection opens at the first call. */
export const connect = (socketPath: string, hello: () => Hello = () => ({})): Mcsdk => {
	const { exchange } = brokerConnection(socketPath, hello);

	let onPreempted: NonNullable<TakeControlOptions["onPreempted"]> = "throw";

	const call = async (request: BrokerRequest, reads: readonly HelperRead[] = [], idle = false, unneeded?: Promise<unknown>): Promise<Outcome<unknown>> => {
		const answer = await exchange(request, idle, unneeded);

		if (answer.ok) return Result.ok(answer.result);
		const error = refusalError(answer.error, "plumbing", reads);

		if (error.kind === "Preempted" && onPreempted === "throw")
			throw new Error(
				`${error.message}. A program that calls takeControl() ends the one that holds control, so this program was ended by the newer one. Wait for the newer program or kill its bash command before starting another, and leave takeControl() out of programs that only read (observe, state)`,
			);

		return Result.err(error);
	};

	const outcomeOf = async <T>(request: GameAction | Extract<BrokerRequest, { kind: "settled" }>): Promise<Outcome<T>> =>
		(await call(request)).andThen((result) => {
			// SAFETY: the broker answers every game action with a `WireOutcome<Applied>` and `settled` with a `WireOutcome<Settled>`.
			const outcome = result as WireOutcome<T>;

			return outcome.ok ? Result.ok(outcome.value) : Result.err(outcome.error);
		});

	const act = (request: GameAction): Promise<Outcome<Applied>> => outcomeOf<Applied>(request);

	const hold = async (request: Extract<GameAction, { kind: "move" | "interact" }>): Promise<Outcome<Held>> =>
		(await act(request)).map((applied) => ({ ...applied, settled: outcomeOf<Settled>({ kind: "settled", command: applied.command }) }));

	// SAFETY: the broker answers each control request with a `ControlStatus`.
	const controlCall = async (kind: "control.status" | "control.take" | "control.release"): Promise<Outcome<ControlStatus>> => (await call({ kind })).map((result) => result as ControlStatus);

	const events = createEvents((request, idle, unneeded) => call(request, [], idle, unneeded));

	const core: Core = {
		send: async (request) => {
			const answer = await exchange(request);

			// SAFETY: the broker answers each request kind with its result in `BrokerRequests`.
			return answer.ok ? Result.ok(answer.result as BrokerRequests[typeof request.kind]["result"]) : Result.err(answer.error);
		},
		events,
		observe: async <A extends ObserveArgs = ObserveArgs>(args?: A): Promise<Outcome<ObservationFor<A>>> =>
			(await call({ kind: "observe", ...args }, args?.reads ?? [])).map((result) => {
				// SAFETY: the broker answers `observe` with a `WireObservation` that has `pixels` exactly when asked.
				const { pixels, ...observation } = result as WireObservation;
				const value = pixels === undefined ? observation : { ...observation, pixels: { width: pixels.width, height: pixels.height, rgba: new Uint8Array(Buffer.from(pixels.rgba, "base64")) } };

				// SAFETY: see above; `value` has `pixels` exactly when `args` asked for them.
				return value as ObservationFor<A>;
			}),
		// SAFETY: the broker answers `state` with a `StateDump`.
		state: async () => (await call({ kind: "state" })).map((result) => result as StateDump),
		move: (args) => hold({ kind: "move", ...args }),
		look: (args) => act({ kind: "look", ...args }),
		aim: (args) => act({ kind: "aim", ...args }),
		say: (text) => act({ kind: "say", text }),
		// SAFETY: the broker answers `notify` with the note's `seq`.
		notify: async (text) => (await call({ kind: "notify", text })).map((result) => result as { seq: number }),
		// SAFETY: the broker answers `heartbeat` with the heartbeat's id.
		heartbeat: async (args) => (await call({ kind: "heartbeat", ...args })).map((result) => result as { id: string }),
		// SAFETY: the broker answers `message` with `{ sent, to }`.
		stop: () => act({ kind: "stop" }),
		...interactCore(act, hold),
		takeControl: (options) => {
			onPreempted = options?.onPreempted ?? "throw";

			return controlCall("control.take");
		},
		releaseControl: () => controlCall("control.release"),
		control: Object.freeze({ status: () => controlCall("control.status") }),
	};

	const ai = aiMember(exchange);
	const log = logMember(exchange);

	return Object.freeze({
		core: Object.freeze(core),
		bot: botMember(core, log),
		log,
		waitFor: createWaitFor(events, core.observe),
		ai,
		reflex: Object.freeze(reflexMember(core, ai)),
	});
};

/** Files a papercut report over a connection of its own, which says `hello` in its `hello`. For the `papercut` command; not part of `mcsdk`. */
export const filePapercut = async (socketPath: string, hello: Hello, report: Papercut): Promise<Outcome<{ recorded: true }>> => {
	const answer = await brokerConnection(socketPath, () => hello).exchange({ kind: "papercut", ...report });

	// SAFETY: the broker answers a papercut with `{ recorded: true }`.
	return answer.ok ? Result.ok(answer.result as { recorded: true }) : Result.err(refusalError(answer.error, "plumbing"));
};
