import { type ControlFence, fence as controlFence } from "./bridge/ids.ts";
import type { EventStream } from "./events.ts";
import type { Game } from "./game.ts";
import type { ActionOutcome } from "./protocol.ts";

/** What of the game an `Ownership` uses: its journal and its stop. */
export type Controlled = { readonly events: Pick<EventStream, "append">; stop: Game["stop"] };

/**
 * Who may send game input: at most one execution at a time, the one that took control last, none while the run is paused, and none once input is closed for good at the end of the run.
 * Every handoff moves the fence before it waits for anything, so the old holder's input in flight is refused and its keys are released, and of two handoffs in flight the later one holds.
 * A pause keeps the holder, and handoffs during it change the holder with no input to fence; the holder gets control back when the pause ends.
 * The journal hears each change when it happens, in the order the changes happen, not when the old holder's keys are released.
 */
export class Ownership<Execution extends { readonly id: string }> {
	private holder: Execution | null = null;
	private input: "open" | "paused" | "closed" = "open";
	private current: ControlFence = controlFence(1);
	/** The latest stop, which every key held before it is up after. */
	private released: Promise<unknown> = Promise.resolve();
	private readonly preempted = new WeakMap<Execution, { by: Execution; at: Date }>();

	constructor(private readonly game: Controlled) {}

	/** The fence every input is sent under. Input sent under an older one is refused. */
	get fence(): ControlFence {
		return this.current;
	}

	/** Whether game input was closed for good by `close`. */
	get closed(): boolean {
		return this.input === "closed";
	}

	/** Whether game input is held back by `pause` until `resume`. */
	get paused(): boolean {
		return this.input === "paused";
	}

	holds(execution: Execution): boolean {
		return this.input === "open" && this.holder === execution;
	}

	/** Who took control from `execution` and when, if it held control and another took it, until it takes control again or lets go. */
	preemptedBy(execution: Execution): { by: Execution; at: Date } | null {
		return this.preempted.get(execution) ?? null;
	}

	/** Gives control to `to` at `at` and resolves with the execution that held it before. Granting it to the holder changes nothing. */
	async grant(to: Execution, at: Date = new Date()): Promise<Execution | null> {
		const from = this.holder;

		if (from === to) return from;
		this.holder = to;
		this.preempted.delete(to);

		if (from !== null) this.preempted.set(from, { by: to, at });

		if (this.input !== "open") return from;

		if (from !== null) this.game.events.append({ kind: "control.lost", execution: from.id, reason: "preempted" });
		this.game.events.append({ kind: "control.granted", execution: to.id });

		if (from !== null) await this.moveFence("preempted");

		return from;
	}

	/** Takes control from `from` if it holds it, and resolves with whether it did. */
	async revoke(from: Execution): Promise<boolean> {
		this.preempted.delete(from);

		if (this.holder !== from) return false;
		this.holder = null;

		if (this.input !== "open") return true;
		this.game.events.append({ kind: "control.lost", execution: from.id, reason: "ended" });

		await this.moveFence("ended");

		return true;
	}

	/** Takes control from the holder until `resume`, and resolves with the holder. Its input in flight is refused, and its keys, like those of an execution that ended just before, are released. */
	async pause(): Promise<Execution | null> {
		return this.withhold("paused");
	}

	/** Takes control from the holder for good: no execution holds it again, and `resume` does nothing. Its input in flight is refused and its keys are released. */
	async close(): Promise<void> {
		await this.withhold("closed");
	}

	/** Gives control back to the holder, the last execution granted it, and returns the holder. */
	resume(): Execution | null {
		if (this.input !== "paused") return this.holder;
		this.input = "open";

		if (this.holder !== null) this.game.events.append({ kind: "control.granted", execution: this.holder.id });

		return this.holder;
	}

	/** The holder's own `stop`: its input in flight ends as stopped, and it keeps control. */
	stop(): Promise<ActionOutcome> {
		return this.moveFence("stop");
	}

	private async withhold(to: "paused" | "closed"): Promise<Execution | null> {
		const held = this.holder;
		const was = this.input;

		if (was === "closed") return held;
		this.input = to;

		if (was === "paused" || held === null) {
			await this.released;

			return held;
		}

		this.game.events.append({ kind: "control.lost", execution: held.id, reason: to === "paused" ? "paused" : "ended" });

		await this.moveFence("ended");

		return held;
	}

	private moveFence(why: "stop" | "preempted" | "ended"): Promise<ActionOutcome> {
		this.current = controlFence(this.current + 1);

		const released = this.game.stop(this.current, why);

		this.released = released;

		return released;
	}
}
