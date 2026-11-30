import { VirtualClock } from "./sim/virtual-clock.ts";
import type { AcceptedAction, EventBody, MotorIntent } from "../src/bridge/domain.ts";
import { degrees } from "../src/bridge/domain.ts";
import { bootId, fence as fenceOf, instant, mintId, observationId, sessionId } from "../src/bridge/ids.ts";
import { InputController } from "../src/bridge/input-controller.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import type { BridgeFrameRef, BridgeKey } from "../src/bridge/port.ts";

export const SESSION = sessionId("s");

export const OFFSET = 7_000_000;

export class Bench {
	readonly clock = new VirtualClock(0);
	readonly world = new World();
	readonly sim = new GameSim({ clock: this.clock, world: this.world, bridgeOffsetMs: OFFSET });
	readonly events: EventBody[] = [];
	readonly input: InputController;
	frame: BridgeFrameRef = { boot: bootId("x"), seq: 0 };
	/** Observations the harness no longer remembers a bridge frame for. */
	readonly forgotten = new Set<string>();
	private n = 0;

	constructor() {
		this.input = new InputController({
			port: this.sim,
			clock: this.clock,
			session: SESSION,
			emit: async (body) => void this.events.push(body),
			frameRefOf: (id) => (this.forgotten.has(id) ? null : this.frame),
		});
	}

	replace(action: AcceptedAction) {
		return this.input.replace(action);
	}

	async boot(): Promise<void> {
		void this.sim.start();
		await this.clock.advance(120);
		const frame = (await this.clock.until(this.sim.newestFrame())).unwrap("frame");
		this.frame = frame!.ref;
		await this.clock.until(this.input.start());
	}

	/** The session and generation the input controller holds once it has started. */
	lease() {
		const { session, generation } = this.input.inspect();

		if (session === null) throw new Error("the input controller holds no session after boot");

		return { session, generation };
	}

	action(intent: MotorIntent, ms = 600, fence = 1): AcceptedAction {
		this.n += 1;

		return { id: mintId<"Action">("act", this.n), fence: fenceOf(fence), basedOn: observationId("o1"), validUntil: instant(this.clock.now() + ms), intent };
	}

	terminal(id: string) {
		return this.events.flatMap((e) => (e.kind === "action" && e.state.kind === "terminal" && e.state.id === id ? [e.state.outcome] : []));
	}
}

export const hold = (...keys: BridgeKey[]): MotorIntent => ({ kind: "keys", keys: keys.length === 0 ? ["forward"] : keys });

export const look = (yaw = 15): MotorIntent => ({ kind: "look", yaw: degrees(yaw), pitch: degrees(0) });

export const tap: MotorIntent = { kind: "tap", key: "inventory" };

export const forwardKeys = (b: Bench) => b.sim.heldKeys;
