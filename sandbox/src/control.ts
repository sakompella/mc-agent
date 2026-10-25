import { type ControlFence, fence as controlFence } from "./bridge/ids.ts";
import type { EventStream } from "./events.ts";
import type { Game } from "./game.ts";
import type { ActionOutcome } from "./protocol.ts";

/** What of the game an `Ownership` uses: its journal and its stop. */
export type Controlled = { readonly events: Pick<EventStream, "append">; stop: Game["stop"] };

/** What an `Ownership` tells of: `moved` each change of who may send input, from one execution to another (either may be none); `taken` each time an execution takes control from the holder, paused or not. */
export type ControlListener<Execution> = {
	moved(from: Execution | null, to: Execution | null): void;
	taken(from: Execution, by: Execution): void;
};

/**
 * Who may send game input: at most one execution at a time, the one that took control last, and none while the run is paused.
 * Every handoff moves the fence before it waits for anything, so the old holder's input in flight is refused and its keys are released, and of two handoffs in flight the later one holds.
 * A pause keeps the holder, and handoffs during it change the holder with no input to fence; the holder gets control back when the pause ends.
 * Listeners hear each change when it happens, in the order the changes happen, not when the old holder's keys are released.
 */
export class Ownership<Execution extends { readonly id: string }> {
	private holder: Execution | null = null;
	private paused = false;
	private current: ControlFence = controlFence(1);

	constructor(
		private readonly game: Controlled,
		private readonly listener: ControlListener<Execution> = { moved: () => undefined, taken: () => undefined },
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

		if (from !== null) this.listener.taken(from, to);

		if (this.paused) return from;

		if (from !== null) this.game.events.append({ kind: "control.lost", execution: from.id, reason: "preempted" });
		this.game.events.append({ kind: "control.granted", execution: to.id });

		const released = from === null ? null : this.moveFence("preempted");

		this.listener.moved(from, to);
		await released;

		return from;
	}

	/** Takes control from `from` if it holds it, and resolves with whether it did. */
	async revoke(from: Execution): Promise<boolean> {
		if (this.holder !== from) return false;
		this.holder = null;

		if (this.paused) return true;
		this.game.events.append({ kind: "control.lost", execution: from.id, reason: "ended" });

		const released = this.moveFence("ended");

		this.listener.moved(from, null);
		await released;

		return true;
	}

	/** Takes control from the holder until `resume`, and resolves with the holder. Its input in flight is refused and its keys are released. */
	async pause(): Promise<Execution | null> {
		const held = this.holder;

		if (this.paused) return held;
		this.paused = true;

		if (held === null) return null;
		this.game.events.append({ kind: "control.lost", execution: held.id, reason: "paused" });

		const released = this.moveFence("ended");

		this.listener.moved(held, null);
		await released;

		return held;
	}

	/** Gives control back to the holder, the last execution granted it, and returns the holder. */
	resume(): Execution | null {
		if (!this.paused) return this.holder;
		this.paused = false;

		if (this.holder !== null) {
			this.listener.moved(null, this.holder);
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
