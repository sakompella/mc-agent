import { Result } from "better-result";
import type { Clock } from "./clock.ts";
import { type AcceptedAction, type ActionOutcome, type ActionState, type CancelReason, type EventBody, type InputSlot, type MotorIntent, type Rejection, slotOf } from "./domain.ts";
import type { BootId, BridgeInstant, CommandId, ControlFence, ControlSessionId, Instant, ObservationId, SessionId } from "./ids.ts";
import { bridgeInstant, commandId as makeCommandId, elapsed, fence as controlFence, instant } from "./ids.ts";
import type { AdmissionReceipt, BridgeFrameRef, BridgeInput, BridgeKey, CommandStatus, ControlSession, GamePort, PortError, StopReceipt, SubmitRefusal, Turn } from "./port.ts";

type InputConfig = {
	/** How long one submitted hold lasts at the bridge. A refresh keeps the action's own hard end. */
	leaseMs: number;
	refreshMs: number;
	/** The most clock-offset uncertainty a movement may be sent under. */
	maxClockUncertaintyMs: number;
	resyncEveryMs: number;
};

/** One tick of the game client, in milliseconds: it applies a queued input, and releases a hold whose lease ended, at its next tick. */
const TICK_MS = 50;

const DEFAULT_INPUT: InputConfig = { leaseMs: 250, refreshMs: 100, maxClockUncertaintyMs: 100, resyncEveryMs: 30_000 };

type InputSnapshot = {
	fence: ControlFence;
	generation: number;
	session: ControlSessionId | null;
	hold: AcceptedAction | null;
	pulse: AcceptedAction | null;
	clock: { offsetMs: number; uncertaintyMs: number } | null;
};

type InputDeps = {
	port: GamePort;
	clock: Clock;
	session: SessionId;
	/** Reports an action's progress to the session. */
	emit: (body: EventBody) => Promise<void>;
	/** The bridge's name for a frame the harness saw. */
	frameRefOf: (id: ObservationId) => BridgeFrameRef | null;
	config?: InputConfig;
};

/** An action in its slot. `over` once its terminal event went out: nothing of it is reported after that. */
type Running = { action: AcceptedAction; abort: AbortController; commandPrefix: string; answer: (state: ActionState) => void; over: boolean };

const oneShot = (intent: Exclude<MotorIntent, { kind: "keys" }>): BridgeInput => {
	switch (intent.kind) {
		case "look":
			return { kind: "look", yaw: intent.yaw, pitch: intent.pitch, overMs: 0 };
		case "aim":
			return { kind: "aim", yaw: intent.yaw, pitch: intent.pitch };
		case "tap":
			return { kind: "tap", key: intent.key };
		case "ui-click":
			return { kind: "click", at: intent.at, button: intent.button, modifier: intent.modifier };
	}
};

const REFUSAL: Record<SubmitRefusal, Rejection> = {
	expired: "expired",
	"stale-generation": "stale-fence",
	"bad-sequence": "bad-sequence",
	"boot-mismatch": "stale-frame",
	"queue-full": "unsupported",
	unsupported: "unsupported",
	"unknown-input": "unknown-input",
	"stale-screen": "wrong-screen",
	"screen-not-clickable": "screen-not-clickable",
};

/** What the bridge's status of a sent command says of it: applied (when, and a look's turn), ended without running, or still to wait for. Once `leaseOver`, a command still queued or unheard of has an unknown outcome. */
type CommandSeen = { kind: "applied"; at: BridgeInstant; turn: Turn | null } | { kind: "ended"; outcome: ActionOutcome } | { kind: "waiting" };

const commandSeen = (mine: CommandStatus | undefined, command: CommandId, leaseOver: boolean): CommandSeen => {
	if (mine?.appliedAt !== undefined && (mine.state === "applied" || mine.state === "expired")) return { kind: "applied", at: mine.appliedAt, turn: mine.turn ?? null };

	if (mine?.state === "expired" || mine?.state === "rejected")
		return { kind: "ended", outcome: { kind: "rejected", reason: mine.state === "rejected" && mine.reason !== undefined ? REFUSAL[mine.reason] : "expired" } };

	if (mine?.state === "revoked") return { kind: "ended", outcome: { kind: "cancelled", reason: "safety" } };

	if ((mine === undefined || mine.state === "queued") && leaseOver) return { kind: "ended", outcome: { kind: "application-unknown", command } };

	return { kind: "waiting" };
};

/** `sentAt` is when the command went to the port. */
type Submitted = { receipt: AdmissionReceipt; sentAt: Instant } | { unknown: CommandId };

const SLOTS: readonly InputSlot[] = ["hold", "pulse"];

/**
 * The only part that sends input. It turns an accepted action into leases, refuses what the fence or the clock forbids, and says honestly
 * when it cannot tell whether an input was applied. Model latency never reaches it: an action's
 * authority ends at its own hard deadline whatever else happens.
 */
export class InputController {
	private control: ControlSession | null = null;
	private generation = 0;
	private sequence = 0;
	private floor = controlFence(0);
	/** The fence of a stop the bridge gave no answer to. The bridge may have moved its generation, so it is read again before the next action. */
	private unanswered: ControlFence | null = null;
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
			this.unanswered = null;
			this.sequence = 0;

			return { boot: control.boot };
		});
	}

	/**
	 * Takes the bridge again after its control session `lost` was lost: ends whatever still runs in the slots, measures the clock offset again and takes a new session,
	 * unless another sender holds the bridge now (`foreign`). Nothing sent under the lost session can apply under the new one: the bridge refuses its session.
	 */
	async retake(lost: ControlSessionId): Promise<Result<"taken" | "foreign", PortError>> {
		for (const slot of SLOTS) await this.endSlot(slot, { kind: "cancelled", reason: "safety" });
		const synced = await this.resync();

		if (synced.isErr()) return Result.err(synced.error);
		const taken = await this.deps.port.retake(lost);

		return taken.map((control) => {
			if (control === null) return "foreign";
			this.control = control;
			this.generation = control.generation;
			this.unanswered = null;
			this.sequence = 0;

			return "taken";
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
		return {
			fence: this.floor,
			generation: this.generation,
			session: this.control?.id ?? null,
			hold: this.slots.hold?.action ?? null,
			pulse: this.slots.pulse?.action ?? null,
			clock: this.sync === null ? null : { offsetMs: this.sync.offsetMs, uncertaintyMs: this.sync.uncertaintyMs },
		};
	}

	/** The deadline on the bridge's clock, moved earlier by the clock error so a late key can never outlive the local deadline. */
	private toBridge(local: Instant, sync: { offsetMs: number; uncertaintyMs: number }): BridgeInstant {
		return bridgeInstant(local + sync.offsetMs - sync.uncertaintyMs);
	}

	/** Reports `state` of the entry's action, unless its terminal event went out already. */
	private report(entry: Running, state: ActionState): Promise<void> {
		if (entry.over) return Promise.resolve();
		entry.over = state.kind === "terminal";

		return this.deps.emit({ kind: "action", action: entry.action.id, state });
	}

	private terminal(entry: Running, outcome: ActionOutcome): Promise<void> {
		return this.report(entry, { kind: "terminal", id: entry.action.id, action: entry.action, outcome });
	}

	/** Ends an action that is still running from outside its own loop. Its `replace` has no first answer to wait for any more, so it settles with this outcome. */
	private async end(entry: Running, outcome: ActionOutcome): Promise<void> {
		entry.abort.abort();
		await this.terminal(entry, outcome);
		entry.answer({ kind: "terminal", id: entry.action.id, action: entry.action, outcome });
	}

	private async refuse(action: AcceptedAction, reason: Rejection): Promise<ActionState> {
		const state: ActionState = { kind: "terminal", id: action.id, action, outcome: { kind: "rejected", reason } };
		await this.deps.emit({ kind: "action", action: action.id, state });

		return state;
	}

	/** Takes an entry out of its slot, if it is still there, and ends it from outside its own loop. */
	private async endSlot(slot: InputSlot, outcome: ActionOutcome): Promise<void> {
		const entry = this.slots[slot];

		if (entry === null) return;
		this.slots[slot] = null;
		await this.end(entry, outcome);
	}

	/** Takes the bridge's generation after the stop of `fence` went unanswered. A status that fails leaves it to the next action. */
	private async readGeneration(control: ControlSession, fence: ControlFence): Promise<void> {
		const status = await this.deps.port.status(control.id);

		if (status.isErr() || this.control !== control) return;
		this.generation = Math.max(this.generation, status.value.generation);

		if (this.unanswered === fence) this.unanswered = null;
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
	 * Starts an action in its slot. Whatever ran there ends as superseded, also when the action is then refused; only an action that is stale by
	 * its fence ends nothing. Resolves when the bridge has answered the first command, or the action was refused. The lease loop goes on after.
	 */
	async replace(action: AcceptedAction): Promise<ActionState> {
		const { clock } = this.deps;

		if (this.control !== null && this.sync !== null && clock.now() - this.sync.at > this.config.resyncEveryMs) await this.resync();

		if (this.control !== null && this.unanswered !== null) await this.readGeneration(this.control, this.unanswered);

		// After the waits: a stop may have raised the floor while it waited.
		if (action.fence < this.floor) return this.refuse(action, "stale-fence");

		const { intent } = action;
		const slot = slotOf(intent);
		const replaced = this.slots[slot];
		this.slots[slot] = null;

		const supersede = async (): Promise<void> => {
			if (replaced !== null) await this.end(replaced, { kind: "superseded", by: action.id });
		};

		const admitted = this.admission(action);

		if (admitted.isErr()) {
			await supersede();

			return this.refuse(action, admitted.error);
		}

		const frame = admitted.value;
		let settled: (state: ActionState) => void = () => undefined;

		const firstAnswer = new Promise<ActionState>((resolve) => {
			settled = resolve;
		});

		const abort = new AbortController();
		const entry: Running = { action, abort, commandPrefix: action.id, answer: settled, over: false };
		this.slots[slot] = entry;
		await supersede();

		if (abort.signal.aborted) return firstAnswer;
		const body = intent.kind === "keys" ? this.runHold(entry, intent.keys, frame) : this.runOneShot(entry, oneShot(intent), frame);

		void body(settled)
			.catch(() => undefined)
			.finally(() => {
				if (this.slots[slot] === entry) this.slots[slot] = null;
			});

		return firstAnswer;
	}

	private async submit(entry: Running, n: number, input: BridgeInput, deadline: Instant, frame: BridgeFrameRef): Promise<Submitted> {
		const commandId = makeCommandId(`${entry.commandPrefix}.${n}`);
		const { control, sync } = this;

		if (control === null || sync === null) return { unknown: commandId };
		const sequence = ++this.sequence;
		const sentAt = instant(this.deps.clock.now());
		const command = { session: control.id, generation: this.generation, sequence, commandId, sourceFrame: frame, deadline: this.toBridge(deadline, sync), input };
		const sent = await this.deps.port.submit(command, entry.abort.signal);

		return sent.isOk() ? { receipt: sent.value, sentAt } : { unknown: commandId };
	}

	private runOneShot(entry: Running, input: BridgeInput, frame: BridgeFrameRef) {
		return async (settled: (s: ActionState) => void): Promise<void> => {
			const { action } = entry;

			const finish = async (outcome: ActionOutcome): Promise<void> => {
				await this.terminal(entry, outcome);
				settled({ kind: "terminal", id: action.id, action, outcome });
			};

			const sent = await this.submit(entry, 1, input, action.validUntil, frame);

			if (entry.abort.signal.aborted) return;

			if ("unknown" in sent) return finish({ kind: "application-unknown", command: sent.unknown });

			if (sent.receipt.result === "rejected") return finish({ kind: "rejected", reason: REFUSAL[sent.receipt.reason] });
			const command = sent.receipt.commandId;
			settled({ kind: "admitted", action, command });
			const applied = await this.awaitApplied(entry, command, action.validUntil);

			if (applied === null) return;
			await this.report(entry, { kind: "running", action, command, sentAt: sent.sentAt, appliedAt: applied.at, appliedLocal: instant(this.deps.clock.now()), turn: applied.turn });
			await this.terminal(entry, { kind: "expired" });
		};
	}

	private runHold(entry: Running, keys: readonly BridgeKey[], frame: BridgeFrameRef) {
		return async (settled: (s: ActionState) => void): Promise<void> => {
			const { action, abort } = entry;
			const { clock } = this.deps;
			let n = 0;
			let reported = false;

			const finish = async (outcome: ActionOutcome): Promise<void> => {
				await this.terminal(entry, outcome);

				if (!reported) settled({ kind: "terminal", id: action.id, action, outcome });
			};

			for (;;) {
				const now = instant(clock.now());

				if (now >= action.validUntil) break;
				const lease = instant(Math.min(now + this.config.leaseMs, action.validUntil));
				const sent = await this.submit(entry, ++n, { kind: "hold", keys, measure: n === 1 }, lease, frame);

				if (abort.signal.aborted) return;

				if ("unknown" in sent) return finish({ kind: "application-unknown", command: sent.unknown });

				if (sent.receipt.result === "rejected") return finish({ kind: "rejected", reason: REFUSAL[sent.receipt.reason] });

				if (!reported) {
					reported = true;
					settled({ kind: "admitted", action, command: sent.receipt.commandId });
					const applied = await this.awaitApplied(entry, sent.receipt.commandId, lease);

					if (applied === null) return;
					await this.report(entry, { kind: "running", action, command: sent.receipt.commandId, sentAt: sent.sentAt, appliedAt: applied.at, appliedLocal: instant(clock.now()), turn: applied.turn });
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

	/** Polls the bridge's status until the command shows as applied, and answers when and, for a look, the turn it made. A command that expired, was rejected (for the reason the bridge gives) or was revoked first never ran, and one still queued or unheard of after its lease ended has an unknown outcome. */
	private async awaitApplied(entry: Running, command: CommandId, until: Instant): Promise<{ at: BridgeInstant; turn: Turn | null } | null> {
		const { clock, port } = this.deps;
		const { abort } = entry;
		const control = this.control;

		if (control === null) return null;

		while (!abort.signal.aborted) {
			const status = await port.status(control.id);

			if (status.isErr()) {
				await this.sleep(this.config.refreshMs, abort.signal);

				if (clock.now() > until + 1000) {
					await this.terminal(entry, { kind: "application-unknown", command });

					return null;
				}

				continue;
			}

			const seen = commandSeen(
				status.value.commands.find((c) => c.commandId === command),
				command,
				clock.now() > until + 500,
			);

			if (seen.kind === "applied") return { at: seen.at, turn: seen.turn };

			if (seen.kind === "ended") {
				await this.terminal(entry, seen.outcome);

				return null;
			}

			await this.sleep(25, abort.signal);
		}

		return null;
	}

	/**
	 * Ends all input under `fence`: later actions with an older fence are refused, and the bridge revokes the generation. A stop the bridge gave no answer to
	 * is null, and only once the lease of a hold sent just before it has run out, so its keys are up.
	 */
	async stop(fence: ControlFence, reason: CancelReason): Promise<StopReceipt | null> {
		this.floor = controlFence(Math.max(this.floor, fence));

		for (const slot of SLOTS) {
			if ((this.slots[slot]?.action.fence ?? fence) < fence) await this.endSlot(slot, { kind: "cancelled", reason });
		}

		if (this.control === null) return null;
		const revoked = await this.deps.port.revoke(this.control.id, this.generation + 1);

		if (revoked.isErr()) {
			this.unanswered = fence;
			await this.deps.clock.sleep(this.config.leaseMs + 2 * TICK_MS);

			return null;
		}

		this.generation = revoked.value.generation;
		this.unanswered = null;

		return revoked.value;
	}
}
