import { type ControlFence, fence as controlFence } from "./bridge/ids.ts";
import type { Game } from "./game.ts";
import type { ActionOutcome } from "./protocol.ts";

/**
 * Who may send game input: at most one execution at a time, the one that took control last, and none while the run is paused.
 * Every handoff moves the fence before it waits for anything, so the old holder's input in flight is refused and its keys are released, and of two handoffs in flight the later one holds.
 * A pause keeps the holder, and handoffs during it change the holder with no input to fence; the holder gets control back when the pause ends.
 */
export class Ownership<Execution extends { readonly id: string }> {
	private holder: Execution | null = null;
	private paused = false;
	private current: ControlFence = controlFence(1);

	/** `onMove` hears every change of who may send input, from one execution to another (either may be none), once the old holder's keys are released. */
	constructor(
		private readonly game: Game,
		private readonly onMove: (from: Execution | null, to: Execution | null) => void = () => undefined,
	) {}

	/** The fence every input is sent under. Input sent under an older one is refused. */
	get fence(): ControlFence {
		return this.current;
	}

	holds(execution: Execution): boolean {
		return !this.paused && this.holder === execution;
	}

	/** Gives control to `to` and resolves with the execution that held it before. Granting it to the holder changes nothing. */
	async grant(to: Execution): Promise<Execution | null> {
		const from = this.holder;

		if (from === to) return from;
		this.holder = to;

		if (this.paused) return from;

		if (from !== null) this.game.events.append({ kind: "control.lost", execution: from.id, reason: "preempted" });
		this.game.events.append({ kind: "control.granted", execution: to.id });

		if (from !== null) await this.moveFence("preempted");
		this.onMove(from, to);

		return from;
	}

	/** Takes control from `from` if it holds it, and resolves with whether it did. */
	async revoke(from: Execution): Promise<boolean> {
		if (this.holder !== from) return false;
		this.holder = null;

		if (this.paused) return true;
		this.game.events.append({ kind: "control.lost", execution: from.id, reason: "ended" });
		await this.moveFence("ended");
		this.onMove(from, null);

		return true;
	}

	/** Takes control from the holder until `resume`, and resolves with the holder. Its input in flight is refused and its keys are released. */
	async pause(): Promise<Execution | null> {
		const held = this.holder;

		if (this.paused) return held;
		this.paused = true;

		if (held === null) return null;
		this.game.events.append({ kind: "control.lost", execution: held.id, reason: "paused" });
		await this.moveFence("ended");
		this.onMove(held, null);

		return held;
	}

	/** Gives control back to the holder, the last execution granted it, and returns the holder. */
	resume(): Execution | null {
		if (!this.paused) return this.holder;
		this.paused = false;

		if (this.holder !== null) {
			this.onMove(null, this.holder);
			this.game.events.append({ kind: "control.granted", execution: this.holder.id });
		}

		return this.holder;
	}

	/** The holder's own `stop`: its input in flight ends as stopped, and it keeps control. */
	stop(): Promise<ActionOutcome> {
		return this.moveFence("stop");
	}

	private moveFence(why: "stop" | "preempted" | "ended"): Promise<ActionOutcome> {
		this.current = controlFence(this.current + 1);

		return this.game.stop(this.current, why);
	}
}
