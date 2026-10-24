import { Result } from "better-result";
import type { Clock } from "./clock.ts";
import { type AcceptedAction, type ActionOutcome, type ActionState, type CancelReason, type EventBody, type InputSlot, type MotorIntent, type Rejection, slotOf, type StopCondition, type VisualSignal } from "./domain.ts";
import type { ActionId, BootId, BridgeInstant, CommandId, ControlFence, ControlSessionId, Instant, ObservationId, SessionId } from "./ids.ts";
import { bridgeInstant, commandId as makeCommandId, elapsed, fence as controlFence, instant, plus, text } from "./ids.ts";
import type { ErrorSink } from "./errors.ts";
import type { AdmissionReceipt, BridgeFrameRef, BridgeInput, BridgeKey, ControlSession, GamePortV2, PortError, StopReceipt, SubmitRefusal } from "./port.ts";

/** The frame stream as the guard reads it: a frame's signals, or that frames stopped or flow again. */
export type GuardEvent = { kind: "frame"; frame: { observation: { signals: readonly VisualSignal[] } } } | { kind: "stalled" } | { kind: "flowing" };

export type InputConfig = {
	/** How long one submitted hold lasts at the bridge. A refresh keeps the action's own hard end. */
	leaseMs: number;
	refreshMs: number;
	/** The most clock-offset uncertainty a movement may be sent under. */
	maxClockUncertaintyMs: number;
	resyncEveryMs: number;
};

export const DEFAULT_INPUT: InputConfig = { leaseMs: 250, refreshMs: 100, maxClockUncertaintyMs: 100, resyncEveryMs: 30_000 };

export type InputSnapshot = { fence: ControlFence; generation: number; session: ControlSessionId | null; hold: AcceptedAction | null; pulse: AcceptedAction | null; clock: { offsetMs: number; uncertaintyMs: number } | null };

export type InputDeps = {
	port: GamePortV2;
	clock: Clock;
	session: SessionId;
	/** Reports an action's progress to the session. */
	emit: (body: EventBody) => Promise<void>;
	/** The bridge's name for a frame the harness saw. */
	frameRefOf: (id: ObservationId) => BridgeFrameRef | null;
	/** When the picture last changed at all, on the same clock. */
	lastChangeAt: () => number;
	config?: InputConfig;
	/** Told of a failure that has no caller to return it to, such as a journal write after the process lost its storage. */
	onError?: ErrorSink;
};

type Running = { action: AcceptedAction; abort: AbortController; commandPrefix: string; done: Promise<void>; startedAt: Instant; answer: (state: ActionState) => void };

const heldKeys = (intent: MotorIntent): readonly BridgeKey[] | null => {
	if (intent.kind === "move" || intent.kind === "drive") return [intent.direction, ...(intent.jump ? (["jump"] as const) : []), ...(intent.gait === "sneak" ? (["sneak"] as const) : [])];

	if (intent.kind === "hold-interaction") return [intent.button];

	if (intent.kind === "keys") return intent.keys;

	return null;
};

const oneShot = (intent: MotorIntent): BridgeInput => {
	switch (intent.kind) {
		case "look":
			return { kind: "look", yaw: intent.yaw, pitch: intent.pitch, overMs: intent.overMs };
		case "tap":
			return { kind: "tap", key: intent.key };
		case "ui-click":
			return { kind: "click", at: intent.at, button: intent.button, modifier: intent.modifier };
		default:
			return { kind: "release" };
	}
};

const REFUSAL: Record<SubmitRefusal, Rejection> = { expired: "expired", "stale-generation": "stale-fence", "bad-sequence": "unsupported", "boot-mismatch": "stale-frame", "queue-full": "unsupported", unsupported: "unsupported", "stale-screen": "wrong-screen" };

/** What a stop condition's signal looked like, in words for the outcome. */
const seenOf = (signal: VisualSignal): ReturnType<typeof text> => {
	switch (signal.kind) {
		case "damage":
			return text(`Health dropped from ${signal.from} to ${signal.to}.`, 200);
		case "death":
			return text(`You died: ${signal.seen}.`, 200);
		case "screen":
			return text(`The screen is now ${signal.value}.`, 200);
		case "tracking-lost":
			return text("The tracked target left the picture.", 200);
		case "scene-change":
			return text("The whole view changed.", 200);
	}
};

const matches = (condition: StopCondition, signal: VisualSignal): boolean => {
	switch (condition.kind) {
		case "screen-changed":
			return signal.kind === "screen";
		case "death":
			return signal.kind === "death";
		case "anchor-lost":
			return signal.kind === "tracking-lost" && signal.anchor === condition.anchor;
		case "scene-change":
			return signal.kind === "scene-change";
		case "no-visible-progress":
			return false;
	}
};

type Submitted = { receipt: AdmissionReceipt } | { unknown: CommandId };

const SLOTS: readonly InputSlot[] = ["hold", "pulse"];

/**
 * The only part that sends input. It turns an accepted action into leases, refuses what the fence or the clock forbids, stops on the
 * action's conditions, and says honestly when it cannot tell whether an input was applied. Model latency never reaches it: an action's
 * authority ends at its own hard deadline whatever else happens.
 */
export class InputController {
	private control: ControlSession | null = null;
	private generation = 0;
	private sequence = 0;
	private floor = controlFence(0);
	private sync: { offsetMs: number; uncertaintyMs: number; at: number } | null = null;
	/** The held keys and the one-shot input, as the session's slots (`InputSlot`): one lease loop and one submission. */
	private readonly slots: Record<InputSlot, Running | null> = { hold: null, pulse: null };
	private readonly config: InputConfig;

	constructor(private readonly deps: InputDeps) {
		this.config = deps.config ?? DEFAULT_INPUT;
	}

	/** Takes the control session, which fences every earlier one, and measures the clock offset. */
	async start(): Promise<Result<{ boot: BootId }, PortError>> {
		const synced = await this.resync();

		if (synced.isErr()) return Result.err(synced.error);
		const taken = await this.deps.port.acquire(this.deps.session);

		return taken.map((control) => {
			this.control = control;
			this.generation = control.generation;
			this.sequence = 0;

			return { boot: control.boot };
		});
	}

	/** The handshake: three round trips, the shortest wins, and its half round trip is the error bound. */
	async resync(): Promise<Result<void, PortError>> {
		let best: { offsetMs: number; uncertaintyMs: number } | null = null;

		for (let i = 0; i < 3; i++) {
			const t0 = this.deps.clock.now();
			const bridge = await this.deps.port.time();
			const t1 = this.deps.clock.now();

			if (bridge.isErr()) return Result.err(bridge.error);
			const candidate = { offsetMs: bridge.value - (t0 + t1) / 2, uncertaintyMs: (t1 - t0) / 2 };

			if (best === null || candidate.uncertaintyMs < best.uncertaintyMs) best = candidate;
		}

		if (best !== null) this.sync = { ...best, at: this.deps.clock.now() };

		return Result.ok(undefined);
	}

	inspect(): InputSnapshot {
		return { fence: this.floor, generation: this.generation, session: this.control?.id ?? null, hold: this.slots.hold?.action ?? null, pulse: this.slots.pulse?.action ?? null, clock: this.sync === null ? null : { offsetMs: this.sync.offsetMs, uncertaintyMs: this.sync.uncertaintyMs } };
	}

	/** The deadline on the bridge's clock, moved earlier by the clock error so a late key can never outlive the local deadline. */
	private toBridge(local: Instant, sync: { offsetMs: number; uncertaintyMs: number }): BridgeInstant {
		return bridgeInstant(local + sync.offsetMs - sync.uncertaintyMs);
	}

	private terminal(action: AcceptedAction, outcome: ActionOutcome): Promise<void> {
		const state: ActionState = { kind: "terminal", id: action.id, action, outcome };

		return this.deps.emit({ kind: "action", action: action.id, state });
	}

	/** Ends an action that is still running from outside its own loop. Its `replace` has no first answer to wait for any more, so it settles with this outcome. */
	private async end(entry: Running, outcome: ActionOutcome): Promise<void> {
		entry.abort.abort();
		await this.terminal(entry.action, outcome);
		entry.answer({ kind: "terminal", id: entry.action.id, action: entry.action, outcome });
	}

	private async refuse(action: AcceptedAction, reason: Rejection): Promise<ActionState> {
		const state: ActionState = { kind: "terminal", id: action.id, action, outcome: { kind: "rejected", reason } };
		await this.deps.emit({ kind: "action", action: action.id, state });

		return state;
	}

	/** The entries of both slots, the hold first. */
	private entries(): Running[] {
		return [this.slots.hold, this.slots.pulse].filter((entry) => entry !== null);
	}

	/** Takes an entry out of its slot, if it is still there, and ends it from outside its own loop. */
	private async endSlot(slot: InputSlot, outcome: ActionOutcome): Promise<void> {
		const entry = this.slots[slot];

		if (entry === null) return;
		this.slots[slot] = null;
		await this.end(entry, outcome);
	}

	/** The refusal of an action that is not stale, or the bridge's name for the frame it was based on. */
	private admission(action: AcceptedAction): Result<BridgeFrameRef, Rejection> {
		if (action.validUntil <= instant(this.deps.clock.now())) return Result.err("expired");

		if (this.control === null || this.sync === null) return Result.err("capability");

		if (this.sync.uncertaintyMs > this.config.maxClockUncertaintyMs) return Result.err("clock-uncertain");
		const frame = this.deps.frameRefOf(action.basedOn);

		return frame === null ? Result.err("stale-frame") : Result.ok(frame);
	}

	/**
	 * Starts an action in its slot. `ends` are the slots the session ended for it (`start-action`): whatever runs in them is ended as
	 * superseded, also when the action is then refused, because the session has already given them up. Only an action that is stale by its
	 * fence ends nothing. Resolves when the bridge has answered the first command, or the action was refused. The lease loop goes on after.
	 */
	async replace(action: AcceptedAction, ends: readonly InputSlot[]): Promise<ActionState> {
		const { clock } = this.deps;

		if (action.fence < this.floor) return this.refuse(action, "stale-fence");

		if (this.control !== null && this.sync !== null && clock.now() - this.sync.at > this.config.resyncEveryMs) await this.resync();

		const replaced = ends.flatMap((s) => {
			const entry = this.slots[s];
			this.slots[s] = null;

			return entry === null ? [] : [entry];
		});

		const supersede = async (): Promise<void> => {
			for (const old of replaced) await this.end(old, { kind: "superseded", by: action.id });
		};

		const admitted = this.admission(action);

		if (admitted.isErr()) {
			await supersede();

			return this.refuse(action, admitted.error);
		}

		const frame = admitted.value;
		const slot = slotOf(action.proposal.intent);
		let settled: (state: ActionState) => void = () => undefined;

		const firstAnswer = new Promise<ActionState>((resolve) => {
			settled = resolve;
		});

		const abort = new AbortController();
		const entry: Running = { action, abort, commandPrefix: action.id, startedAt: instant(clock.now()), done: Promise.resolve(), answer: settled };
		this.slots[slot] = entry;
		await supersede();

		if (abort.signal.aborted) return firstAnswer;
		const held = heldKeys(action.proposal.intent);
		const body = held === null ? this.runOneShot(entry, frame) : this.runHold(entry, held, frame);

		entry.done = body(settled)
			.catch((error) => this.deps.onError?.(String(error)))
			.finally(() => {
				if (this.slots[slot] === entry) this.slots[slot] = null;
			});

		return firstAnswer;
	}

	private async submit(entry: Running, n: number, input: BridgeInput, deadline: Instant, frame: BridgeFrameRef): Promise<Submitted> {
		const commandId = makeCommandId(`${entry.commandPrefix}.${n}`);
		const control = this.control;
		const sync = this.sync;

		if (control === null || sync === null) return { unknown: commandId };
		const sequence = ++this.sequence;

		for (let attempt = 0; attempt < 2; attempt++) {
			const sent = await this.deps.port.submit({ session: control.id, generation: this.generation, sequence, commandId, sourceFrame: frame, deadline: this.toBridge(deadline, sync), input });

			if (sent.isOk()) return { receipt: sent.value };
		}

		return { unknown: commandId };
	}

	private runOneShot(entry: Running, frame: BridgeFrameRef) {
		return async (settled: (s: ActionState) => void): Promise<void> => {
			const { action } = entry;

			const finish = async (outcome: ActionOutcome): Promise<void> => {
				await this.terminal(action, outcome);
				settled({ kind: "terminal", id: action.id, action, outcome });
			};

			const sent = await this.submit(entry, 1, oneShot(action.proposal.intent), action.validUntil, frame);

			if ("unknown" in sent) return finish({ kind: "application-unknown", command: sent.unknown });

			if (sent.receipt.result === "rejected") return finish({ kind: "rejected", reason: REFUSAL[sent.receipt.reason] });
			const command = sent.receipt.commandId;
			settled({ kind: "admitted", action, command });
			const applied = await this.awaitApplied(entry, command, action.validUntil);

			if (applied === null) return;
			await this.deps.emit({ kind: "action", action: action.id, state: { kind: "running", action, command, appliedAt: applied, appliedLocal: instant(this.deps.clock.now()) } });
			await this.terminal(action, { kind: "expired" });
		};
	}

	private runHold(entry: Running, keys: readonly BridgeKey[], frame: BridgeFrameRef) {
		return async (settled: (s: ActionState) => void): Promise<void> => {
			const { action, abort } = entry;
			const { clock } = this.deps;
			let n = 0;
			let reported = false;

			const finish = async (outcome: ActionOutcome): Promise<void> => {
				await this.terminal(action, outcome);

				if (!reported) settled({ kind: "terminal", id: action.id, action, outcome });
			};

			for (;;) {
				const now = instant(clock.now());

				if (now >= action.validUntil) break;
				const lease = instant(Math.min(now + this.config.leaseMs, action.validUntil));
				const sent = await this.submit(entry, ++n, { kind: "hold", keys }, lease, frame);

				if (abort.signal.aborted) return;

				if ("unknown" in sent) return finish({ kind: "application-unknown", command: sent.unknown });

				if (sent.receipt.result === "rejected") return finish({ kind: "rejected", reason: REFUSAL[sent.receipt.reason] });

				if (!reported) {
					reported = true;
					settled({ kind: "admitted", action, command: sent.receipt.commandId });
					const appliedAt = await this.awaitApplied(entry, sent.receipt.commandId, lease);

					if (appliedAt === null) return;
					await this.deps.emit({ kind: "action", action: action.id, state: { kind: "running", action, command: sent.receipt.commandId, appliedAt, appliedLocal: instant(clock.now()) } });
				}

				if (abort.signal.aborted) return;

				if (lease >= action.validUntil) {
					await this.sleep(elapsed(instant(clock.now()), action.validUntil), abort.signal);
					break;
				}

				await this.sleep(this.config.refreshMs, abort.signal);

				if (abort.signal.aborted) return;
			}

			if (abort.signal.aborted) return;
			await finish({ kind: "expired" });
		};
	}

	private sleep(ms: number, signal: AbortSignal): Promise<void> {
		if (signal.aborted || ms <= 0) return Promise.resolve();

		return new Promise<void>((resolve) => {
			signal.addEventListener("abort", () => resolve(), { once: true });
			void this.deps.clock.sleep(ms).then(resolve);
		});
	}

	/** Polls the bridge's status until the command shows as applied. A command that expired, was rejected (for the reason the bridge gives) or was revoked first never ran, and one still queued or unheard of after its lease ended has an unknown outcome. */
	private async awaitApplied(entry: Running, command: CommandId, until: Instant): Promise<BridgeInstant | null> {
		const { clock, port } = this.deps;
		const { action, abort } = entry;
		const control = this.control;

		if (control === null) return null;

		while (!abort.signal.aborted) {
			const status = await port.status(control.id);

			if (status.isErr()) {
				await this.sleep(this.config.refreshMs, abort.signal);

				if (clock.now() > until + 1000) {
					await this.terminal(action, { kind: "application-unknown", command });

					return null;
				}

				continue;
			}

			const mine = status.value.commands.find((c) => c.commandId === command);

			if (mine?.appliedAt !== undefined && (mine.state === "applied" || mine.state === "expired")) return mine.appliedAt;

			if (mine?.state === "expired" || mine?.state === "rejected") {
				await this.terminal(action, { kind: "rejected", reason: mine.state === "rejected" && mine.reason !== undefined ? REFUSAL[mine.reason] : "expired" });

				return null;
			}

			if (mine?.state === "revoked") {
				await this.terminal(action, { kind: "cancelled", reason: "safety" });

				return null;
			}

			if ((mine === undefined || mine.state === "queued") && clock.now() > until + 500) {
				await this.terminal(action, { kind: "application-unknown", command });

				return null;
			}

			await this.sleep(25, abort.signal);
		}

		return null;
	}

	/** Lets a hold lapse: its lease loop stops, and its keys let go when the lease that is out ends. No release is sent and no fence moves. */
	async stopRenewing(action: ActionId, reason: CancelReason): Promise<void> {
		if (this.slots.hold?.action.id === action) await this.endSlot("hold", { kind: "cancelled", reason });
	}

	/** Stops the lease loop without touching the bridge, as a dying process would. Only crash tests call it. */
	abandon(): void {
		for (const entry of this.entries()) entry.abort.abort();
		this.slots.hold = null;
		this.slots.pulse = null;
	}

	/** Ends all input under `fence`: later actions with an older fence are refused, and the bridge revokes the generation. */
	async stop(fence: ControlFence, reason: CancelReason): Promise<StopReceipt | null> {
		this.floor = controlFence(Math.max(this.floor, fence));

		for (const slot of SLOTS) {
			if ((this.slots[slot]?.action.fence ?? fence) < fence) await this.endSlot(slot, { kind: "cancelled", reason });
		}

		if (this.control === null) return null;
		const revoked = await this.deps.port.revoke(this.control.id, this.generation + 1);

		return revoked
			.tap((receipt) => {
				this.generation = receipt.generation;
			})
			.unwrapOr(null);
	}

	private report(work: Promise<void | Submitted>): void {
		work.catch((error) => this.deps.onError?.(String(error)));
	}

	/** What the guard does with a frame: stop a running action when one of its conditions holds. */
	onHub(event: GuardEvent): void {
		for (const slot of SLOTS) this.guard(slot, event);
	}

	private guard(slot: InputSlot, event: GuardEvent): void {
		const entry = this.slots[slot];

		if (entry === null) return;

		if (event.kind === "stalled") {
			this.report(this.guardStop(slot, entry, null, text("Pictures stopped arriving.", 200)));

			return;
		}

		if (event.kind !== "frame") return;

		for (const signal of event.frame.observation.signals) {
			const hit = entry.action.proposal.stopWhen.find((c) => matches(c, signal));

			if (hit !== undefined) {
				this.report(this.guardStop(slot, entry, hit, seenOf(signal)));

				return;
			}
		}

		const window = entry.action.proposal.stopWhen.find((c): c is Extract<StopCondition, { kind: "no-visible-progress" }> => c.kind === "no-visible-progress");
		const idle = this.deps.clock.now() - Math.max(this.deps.lastChangeAt(), entry.startedAt);

		if (window !== undefined && idle >= window.windowMs) this.report(this.guardStop(slot, entry, window, text("Nothing in the picture changed.", 200)));
	}

	/** Ends an entry whose condition held. Ending a hold lets go of its keys at once. */
	private async guardStop(slot: InputSlot, entry: Running, condition: StopCondition | null, seen: ReturnType<typeof text>): Promise<void> {
		if (this.slots[slot] !== entry || entry.abort.signal.aborted) return;
		entry.abort.abort();
		this.slots[slot] = null;
		const frame = this.deps.frameRefOf(entry.action.basedOn);
		const now = instant(this.deps.clock.now());

		if (slot === "hold" && frame !== null) this.report(this.submit({ ...entry, commandPrefix: `${entry.action.id}.stop` }, 1, { kind: "release" }, plus(now, this.config.leaseMs), frame));
		await this.end(entry, condition === null ? { kind: "cancelled", reason: "safety" } : { kind: "condition-met", condition, seen });
	}
}
