import { Result } from "better-result";
import { BridgePort, type BridgePortOptions } from "./bridge/bridge-port.ts";
import { EventStream } from "./events.ts";
import type { Clock } from "./bridge/clock.ts";
import type { AcceptedAction, ActionOutcome, CancelReason, EventBody, MotorIntent, Rejection } from "./bridge/domain.ts";
import { degrees, slotOf } from "./bridge/domain.ts";
import { type ActionId, type BridgeInstant, chatSendId, type CommandId, type ControlFence, type ControlSessionId, commandId, instant, mintId, type ObservationId, observationId, sessionId, text } from "./bridge/ids.ts";
import { InputController } from "./bridge/input-controller.ts";
import type { BridgeFrame, BridgeFrameRef, BridgeKey, GamePortV2, PortError } from "./bridge/port.ts";
import type * as sdk from "../../mcsdk/src/types.ts";
import type { ActionOutcome as Outcome } from "./protocol.ts";

export const programmingBridgePort = (options: Omit<BridgePortOptions, "frameSize">): BridgePort => new BridgePort({ ...options, frameSize: "source" });

const err = (error: sdk.PlumbingError): Outcome => ({ ok: false, error });

const applied = (command: CommandId, appliedAt: number, ended?: sdk.Applied["ended"]): Outcome => ({ ok: true, value: ended === undefined ? { command, appliedAt } : { command, appliedAt, ended } });

const unknown = (command: CommandId): Outcome => err({ kind: "ApplicationUnknown", phase: "application", command });

/** The input controller's refusals as the SDK's plumbing errors. It gives only the first five. */
const REJECTED: Record<Rejection, sdk.PlumbingError> = {
	"stale-fence": { kind: "StaleCommand", phase: "ownership" },
	"wrong-screen": { kind: "StaleScreen", phase: "application" },
	expired: { kind: "Busy", phase: "dispatch" },
	unsupported: { kind: "Busy", phase: "dispatch" },
	"stale-frame": { kind: "ClientGone", phase: "dispatch" },
	capability: { kind: "ClientGone", phase: "dispatch" },
	"clock-uncertain": { kind: "ClientGone", phase: "dispatch" },
	"stale-basis": { kind: "StaleCommand", phase: "ownership" },
	"intervening-input": { kind: "StaleCommand", phase: "ownership" },
	"wrong-owner": { kind: "StaleCommand", phase: "ownership" },
	mode: { kind: "StaleCommand", phase: "ownership" },
	"wrong-mode": { kind: "StaleCommand", phase: "ownership" },
	"never-applied": { kind: "StaleCommand", phase: "ownership" },
};

/** Why the broker ends an execution's input: its own `stop`, another execution taking control, or the execution ending or losing its connection. */
export type StopWhy = "stop" | "preempted" | "ended";

const CANCEL_REASON: Record<StopWhy, CancelReason> = { stop: "request", preempted: "operator-stop", ended: "safety" };

/** What became of an input once it ended. A hold whose application was never seen is unknown, never applied. */
const resultOf = (outcome: ActionOutcome, seen: { command: CommandId; appliedAt: BridgeInstant | null }): Outcome => {
	const ended = (how: NonNullable<sdk.Applied["ended"]>): Outcome => (seen.appliedAt === null ? unknown(seen.command) : applied(seen.command, seen.appliedAt, how));

	switch (outcome.kind) {
		case "rejected":
			return err(REJECTED[outcome.reason]);
		case "application-unknown":
			return unknown(outcome.command ?? seen.command);
		case "cancelled":
			if (outcome.reason === "request") return ended("stopped");

			return err({ kind: "Cancelled", phase: "ownership", reason: outcome.reason === "operator-stop" ? "preempted" : "control-lost" });
		case "superseded":
			return ended("replaced");
		case "expired":
		case "condition-met":
			return ended("duration");
	}
};

const keysOf = (args: sdk.MoveArgs): BridgeKey[] => [
	...(args.forward === 1 ? (["forward"] as const) : args.forward === -1 ? (["back"] as const) : []),
	...(args.strafe === 1 ? (["right"] as const) : args.strafe === -1 ? (["left"] as const) : []),
	...(args.gait === "sprint" ? (["sprint"] as const) : args.gait === "sneak" ? (["sneak"] as const) : []),
	...(args.jump === true ? (["jump"] as const) : []),
];

/** How long a one-shot input (a look, a tap, a click) may wait to be applied. */
export const ONE_SHOT_MS = 1000;

/** How long `stop` waits to see the release applied. */
const RELEASE_WAIT_MS = 1000;

type Waiting = { slot: "hold" | "pulse"; command: CommandId; appliedAt: BridgeInstant | null; settle: (outcome: Outcome) => void };

/**
 * The game as the broker drives it: one bridge port and the input controller, which owns the leases, fences and command ids.
 * Every input of every execution goes through here, so there is one sender. A hold is renewed here, never by the program.
 */
export class Game {
	readonly events: EventStream;
	private readonly input: InputController;
	private latest: BridgeFrameRef | null = null;
	private actions = 0;
	private readonly waiting = new Map<ActionId, Waiting>();
	/** The frame each running action was chosen on, under the observation id the action is based on: the bridge submits it with that frame's screen. */
	private readonly basis = new Map<ObservationId, BridgeFrameRef>();

	constructor(
		private readonly port: GamePortV2,
		private readonly clock: Clock,
	) {
		this.events = new EventStream(port);
		this.input = new InputController({ port, clock, session: sessionId("broker"), emit: (body) => this.onEvent(body), frameRefOf: (id) => this.basis.get(id) ?? null, lastChangeAt: () => clock.now() });
	}

	async close(): Promise<void> {
		await this.port.close?.();
	}

	/** The bridge's control session the game took at `start`; null before. */
	get controlSession(): ControlSessionId | null {
		return this.input.inspect().session;
	}

	/** Takes the bridge's control session, which fences every earlier one and releases whatever it held. */
	async start(): Promise<Result<void, PortError>> {
		return (await this.input.start()).map(() => undefined);
	}

	private async onEvent(body: EventBody): Promise<void> {
		const entry = this.waiting.get(body.action);

		if (entry === undefined) return;
		const { state } = body;

		if (state.kind === "admitted") entry.command = state.command;

		if (state.kind === "running") {
			entry.command = state.command;
			entry.appliedAt = state.appliedAt;

			if (entry.slot === "pulse") this.finish(body.action, applied(state.command, state.appliedAt));
		}

		if (state.kind === "terminal") this.finish(body.action, resultOf(state.outcome, entry));
	}

	private finish(action: ActionId, outcome: Outcome): void {
		this.waiting.get(action)?.settle(outcome);
		this.waiting.delete(action);
		this.basis.delete(observationId(action));
	}

	/** The newest frame, which later input is sent as chosen on unless it names its own, or null when the client has no frame or does not answer. */
	async newestFrame(): Promise<BridgeFrame | null> {
		const frame = await this.port.newestFrame();

		if (frame.isErr() || frame.value === null) return null;
		this.latest = frame.value.ref;

		return frame.value;
	}

	/** The newest frame and the screen the client showed with it, or null when the client has no frame or does not answer. */
	async observe(): Promise<sdk.Observation | null> {
		const frame = await this.newestFrame();

		if (frame === null) return null;
		const { ref, screenId, png, capturedAtUtc, screen } = frame;

		return {
			frame: `${ref.boot}:${ref.seq}`,
			png: Buffer.from(png).toString("base64"),
			capturedAt: capturedAtUtc,
			screen: screen === null ? null : { id: screenId, kind: screen.kind, title: screen.title },
			hud: screen?.hud ?? null,
			slots: (screen?.slots ?? []).flatMap(({ place, item, count }) => (place === null ? [] : [{ group: place.group, index: place.index, item: item === null ? null : { name: item, count } }])),
			carried: screen === null || screen.carried === null ? null : { name: screen.carried.item, count: screen.carried.count },
		};
	}

	/**
	 * Runs one input under `fence`, as chosen on `chosenOn` or else the newest frame, and resolves with what became of it: a hold when it ends,
	 * a one-shot input when the client applied it.
	 */
	async send(prefix: string, fence: ControlFence, intent: MotorIntent, ms: number, chosenOn?: BridgeFrameRef): Promise<Outcome> {
		const frame = chosenOn ?? this.latest ?? (await this.newestFrame())?.ref;
		const id = mintId<"Action">(`${prefix}.a`, ++this.actions);
		const basedOn = observationId(id);

		if (frame !== undefined) this.basis.set(basedOn, frame);
		const now = this.clock.now();
		const action: AcceptedAction = { id, decision: null, path: "direct", fence, basedOn, issuedAt: instant(now), validUntil: instant(now + ms), proposal: { intent, stopWhen: [], reason: text(`mcsdk ${intent.kind}`) } };
		const slot = slotOf(intent);
		const done = new Promise<Outcome>((settle) => this.waiting.set(id, { slot, command: commandId(`${id}.1`), appliedAt: null, settle }));

		await this.input.replace(action, [slot]);

		return done;
	}

	async move(prefix: string, fence: ControlFence, args: sdk.MoveArgs): Promise<Outcome> {
		if (args.gait === "sprint" && args.forward !== 1) return err({ kind: "BadArgument", phase: "validation", field: "gait", message: "sprint needs forward 1" });

		return this.send(prefix, fence, { kind: "keys", keys: keysOf(args) }, args.durationMs);
	}

	async look(prefix: string, fence: ControlFence, args: sdk.LookArgs): Promise<Outcome> {
		return this.send(prefix, fence, { kind: "look", yaw: degrees(args.yaw), pitch: degrees(args.pitch), overMs: 0 }, ONE_SHOT_MS);
	}

	/** Says `text` in chat once under `id`; a repeated id sends nothing. */
	async say(id: string, text: string): Promise<Outcome> {
		const sent = await this.port.sendChat(chatSendId(id), text);

		return sent.isOk() ? applied(commandId(id), this.clock.now()) : unknown(commandId(id));
	}

	/**
	 * Ends every input older than `fence` and revokes the bridge's generation, so input in flight is refused, then waits to see the release applied.
	 * The inputs that end resolve with how they ended: a `stop` of the program's own ends them as stopped, the others as cancelled.
	 */
	async stop(fence: ControlFence, why: StopWhy): Promise<Outcome> {
		const receipt = await this.input.stop(fence, CANCEL_REASON[why]);
		const session = this.input.inspect().session;

		if (receipt === null || session === null) return err({ kind: "ClientGone", phase: "dispatch" });
		const command = commandId(`stop.g${receipt.generation}`);
		const until = this.clock.now() + RELEASE_WAIT_MS;

		while (this.clock.now() < until) {
			const status = await this.port.status(session);

			if (status.isOk() && status.value.releasedAt !== null && status.value.releasedAt >= receipt.installedAt) return applied(command, status.value.releasedAt);
			await this.clock.sleep(25);
		}

		return unknown(command);
	}
}
