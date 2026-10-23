import { type ControlFence, fence as controlFence } from "../../agent-ts/src/ids.ts";
import type { Game } from "./game.ts";
import type { ActionOutcome } from "./protocol.ts";

/**
 * Who may send game input: at most one execution at a time, the one the runtime last granted control to.
 * Every handoff moves the fence before it waits for anything, so the old holder's input in flight is refused and its keys are released, and of two handoffs in flight the later one holds.
 */
export class Ownership<Execution extends { readonly id: string }> {
	private holder: Execution | null = null;
	private current: ControlFence = controlFence(1);

	constructor(private readonly game: Game) {}

	/** The fence every input is sent under. Input sent under an older one is refused. */
	get fence(): ControlFence {
		return this.current;
	}

	holds(execution: Execution): boolean {
		return this.holder === execution;
	}

	/** Gives control to `to` and resolves with the execution that held it before. Granting it to the holder changes nothing. */
	async grant(to: Execution): Promise<Execution | null> {
		const from = this.holder;

		if (from === to) return from;
		this.holder = to;

		if (from !== null) this.game.events.append({ kind: "control.lost", execution: from.id, reason: "preempted" });
		this.game.events.append({ kind: "control.granted", execution: to.id });

		if (from !== null) await this.moveFence("preempted");

		return from;
	}

	/** Takes control from `from` if it holds it, and resolves with whether it did. */
	async revoke(from: Execution): Promise<boolean> {
		if (this.holder !== from) return false;
		this.holder = null;
		this.game.events.append({ kind: "control.lost", execution: from.id, reason: "ended" });
		await this.moveFence("ended");

		return true;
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
