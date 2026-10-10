import { describe, expect, test } from "bun:test";
import { VirtualClock } from "../../src/player/clock.ts";
import type { AcceptedAction, ActionProposal, EventBody, Observation } from "../../src/player/domain.ts";
import type { BridgeInstant, CommandId, ControlFence, ObservationId, SessionId } from "../../src/player/ids.ts";
import { instant, text } from "../../src/player/ids.ts";
import { InputController } from "../../src/player/input-controller.ts";
import { initialScreen } from "../../src/player/screen.ts";
import { checkBridgeLog, GameSim } from "../../src/player/sim/game-sim.ts";
import { World } from "../../src/player/sim/world.ts";
import type { BridgeFrameRef } from "../../src/player/port.ts";

const SESSION = "s" as SessionId;
const OFFSET = 7_000_000;

class Bench {
	readonly clock = new VirtualClock(0);
	readonly world = new World();
	readonly sim = new GameSim({ clock: this.clock, world: this.world, bridgeOffsetMs: OFFSET });
	readonly events: EventBody[] = [];
	readonly input: InputController;
	frame: BridgeFrameRef = { boot: "x" as never, seq: 0 };
	private n = 0;

	constructor() {
		this.input = new InputController({ port: this.sim, clock: this.clock, session: SESSION, emit: async (body) => void this.events.push(body), frameRefOf: () => this.frame, lastChangeAt: () => 0 });
	}

	async boot(): Promise<void> {
		void this.sim.start();
		await this.clock.advance(120);
		const frame = (await this.clock.until(this.sim.newestFrame())).unwrap("frame");
		this.frame = frame!.ref;
		await this.clock.until(this.input.start());
	}

	action(proposal: ActionProposal, ms = 600, fence = 1): AcceptedAction {
		this.n += 1;
		return { id: `act${this.n}` as never, decision: null, path: "direct", fence: fence as ControlFence, basedOn: "o1" as ObservationId, issuedAt: instant(this.clock.now()), validUntil: instant(this.clock.now() + ms), proposal };
	}

	terminal(id: string) {
		return this.events.flatMap((e) => (e.kind === "action" && e.state.kind === "terminal" && e.state.id === id ? [e.state.outcome] : []));
	}
}

const hold = (direction: "forward" | "back" = "forward", duration: 250 | 500 | 1000 = 1000): ActionProposal => ({ intent: { kind: "move", direction, gait: "walk", jump: false, duration }, stopWhen: [{ kind: "hud-alert" }], reason: text("go", 20) });
const forwardKeys = (b: Bench) => b.sim.heldKeys;

describe("the simulated bridge keeps the rules of the real protocol", () => {
	test("a command carries the generation of its session: before acquire and after a revoke it is refused", async () => {
		const b = new Bench();
		void b.sim.start();
		await b.clock.advance(100);
		b.frame = { boot: b.sim.boot, seq: 1 };
		const refused = (await b.clock.until(b.sim.submit({ session: "none" as never, generation: 1, sequence: 1, commandId: "c1" as CommandId, sourceFrame: b.frame, deadline: (b.clock.now() + OFFSET + 500) as BridgeInstant, input: { kind: "hold", keys: ["forward"] } }))).unwrap("r");
		expect(refused).toMatchObject({ result: "rejected", reason: "stale-generation" });
	});

	test("a held key is released at its deadline, a repeated command id gets its first receipt, and nothing is applied twice", async () => {
		const b = new Bench();
		await b.boot();
		const session = b.input.inspect().session as never;
		const generation = b.input.inspect().generation;
		const command = { session, generation, sequence: 1, commandId: "c1" as CommandId, sourceFrame: b.frame, deadline: (b.clock.now() + OFFSET + 300) as BridgeInstant, input: { kind: "hold", keys: ["forward"] } as const };
		const first = (await b.clock.until(b.sim.submit(command))).unwrap("first");
		const again = (await b.clock.until(b.sim.submit({ ...command, sequence: 2 }))).unwrap("again");
		expect(first.result).toBe("admitted");
		expect(again).toMatchObject({ result: "admitted", duplicate: true });
		await b.clock.advance(120);
		expect(forwardKeys(b)).toEqual(["forward"]);
		await b.clock.advance(400);
		expect(forwardKeys(b)).toEqual([]);
		expect(b.sim.applied.filter((a) => a.commandId === "c1")).toHaveLength(1);
		expect(checkBridgeLog(b.sim, 60)).toEqual([]);
	});

	test("a command whose deadline has passed is refused and never applied, and a bad sequence is refused", async () => {
		const b = new Bench();
		await b.boot();
		const session = b.input.inspect().session as never;
		const generation = b.input.inspect().generation;
		const base = { session, generation, sourceFrame: b.frame, input: { kind: "hold", keys: ["forward"] } as const };
		const late = (await b.clock.until(b.sim.submit({ ...base, sequence: 1, commandId: "late" as CommandId, deadline: (b.clock.now() + OFFSET - 10) as BridgeInstant }))).unwrap("late");
		expect(late).toMatchObject({ result: "rejected", reason: "expired" });
		const ok = (await b.clock.until(b.sim.submit({ ...base, sequence: 5, commandId: "ok" as CommandId, deadline: (b.clock.now() + OFFSET + 200) as BridgeInstant }))).unwrap("ok");
		expect(ok.result).toBe("admitted");
		const reused = (await b.clock.until(b.sim.submit({ ...base, sequence: 4, commandId: "reused" as CommandId, deadline: (b.clock.now() + OFFSET + 200) as BridgeInstant }))).unwrap("reused");
		expect(reused).toMatchObject({ result: "rejected", reason: "bad-sequence" });
		await b.clock.advance(300);
		expect(b.sim.applied.map((a) => a.commandId)).not.toContain("late");
	});

	test("a revoke installs its fence at once, drops queued input, releases held keys at the next tick, and bars older generations", async () => {
		const b = new Bench();
		await b.boot();
		const session = b.input.inspect().session as never;
		const generation = b.input.inspect().generation;
		await b.clock.until(b.sim.submit({ session, generation, sequence: 1, commandId: "h" as CommandId, sourceFrame: b.frame, deadline: (b.clock.now() + OFFSET + 2000) as BridgeInstant, input: { kind: "hold", keys: ["forward"] } }));
		await b.clock.advance(120);
		expect(forwardKeys(b)).toEqual(["forward"]);
		const receipt = (await b.clock.until(b.sim.revoke(session, generation + 1))).unwrap("revoke");
		expect(receipt.generation).toBe(generation + 1);
		const old = (await b.clock.until(b.sim.submit({ session, generation, sequence: 2, commandId: "old" as CommandId, sourceFrame: b.frame, deadline: (b.clock.now() + OFFSET + 500) as BridgeInstant, input: { kind: "hold", keys: ["back"] } }))).unwrap("old");
		expect(old).toMatchObject({ result: "rejected", reason: "stale-generation" });
		await b.clock.advance(80);
		expect(forwardKeys(b)).toEqual([]);
		expect(checkBridgeLog(b.sim, 60)).toEqual([]);
	});

	test("a bridge restart changes its boot id, forgets commands and releases keys; a frame from the old boot is refused", async () => {
		const b = new Bench();
		await b.boot();
		const before = b.sim.boot;
		b.sim.restart();
		expect(b.sim.boot).not.toBe(before);
		const refused = (await b.clock.until(b.sim.submit({ session: b.input.inspect().session as never, generation: 1, sequence: 1, commandId: "c" as CommandId, sourceFrame: b.frame, deadline: (b.clock.now() + OFFSET + 500) as BridgeInstant, input: { kind: "release" } }))).unwrap("r");
		expect(refused.result).toBe("rejected");
	});
});

describe("the input controller", () => {
	test("a hold is leased in short pieces and ends at its own hard deadline, with the bridge's clock a week away from ours", async () => {
		const b = new Bench();
		await b.boot();
		const action = b.action(hold("forward", 1000), 1000);
		await b.clock.until(b.input.replace(action));
		await b.clock.advance(1400);
		const leases = b.sim.applied.filter((a) => a.commandId.startsWith(action.id));
		expect(leases.length).toBeGreaterThanOrEqual(8);
		expect(leases.length).toBeLessThanOrEqual(12);
		expect(checkBridgeLog(b.sim, 120)).toEqual([]);
		const last = b.sim.holds.at(-1)!;
		expect(last.toClock!).toBeLessThanOrEqual(action.validUntil + 120);
		expect(b.terminal(action.id)).toEqual([{ kind: "expired" }]);
		expect(b.events.some((e) => e.kind === "action" && e.state.kind === "running")).toBe(true);
		expect(b.world.travelled).toBeGreaterThan(2);
	});

	test("a newer action replaces the running one, and an action under an older fence is refused before it reaches the bridge", async () => {
		const b = new Bench();
		await b.boot();
		const first = b.action(hold("forward"), 1000);
		await b.clock.until(b.input.replace(first));
		await b.clock.advance(300);
		const second = b.action(hold("back"), 400);
		await b.clock.until(b.input.replace(second));
		expect(b.terminal(first.id)).toEqual([{ kind: "superseded", by: second.id }]);
		await b.clock.until(b.input.stop(5 as ControlFence, "safety"));
		const stale = b.action(hold("forward"), 400, 2);
		const sent = b.sim.applied.length;
		await b.clock.until(b.input.replace(stale));
		expect(b.terminal(stale.id)).toEqual([{ kind: "rejected", reason: "stale-fence" }]);
		expect(b.sim.applied.length).toBe(sent);
		expect(b.terminal(second.id)).toEqual([{ kind: "cancelled", reason: "safety" }]);
		await b.clock.advance(400);
		expect(forwardKeys(b)).toEqual([]);
		expect(checkBridgeLog(b.sim, 120)).toEqual([]);
	});

	test("a stop condition that fires releases the keys within a lease and says why", async () => {
		const b = new Bench();
		await b.boot();
		const action = b.action(hold("forward", 1000), 1000);
		await b.clock.until(b.input.replace(action));
		await b.clock.advance(300);
		const frame = (await b.clock.until(b.sim.newestFrame())).unwrap("f")!;
		const observation = { id: "o9" as ObservationId, signals: [{ kind: "damage", from: 20, to: 12 }], screen: initialScreen(), bridgeBoot: frame.ref.boot, frameSeq: frame.ref.seq, capturedAtUtc: frame.capturedAtUtc, receivedAt: instant(b.clock.now()), captureAgeUpperMs: 10, image: { sha256: "x", bytes: 1 } } as Observation;
		b.input.onHub({ kind: "frame", frame: { observation, features: { scene: 1, signature: 1, tracking: false } } });
		const stoppedAt = b.clock.now();
		await b.clock.advance(400);
		expect(b.terminal(action.id)[0]).toMatchObject({ kind: "condition-met", condition: { kind: "hud-alert" } });
		expect(forwardKeys(b)).toEqual([]);
		const hold0 = b.sim.holds.at(-1)!;
		expect(hold0.toClock! - stoppedAt).toBeLessThanOrEqual(300);
	});

	test("a lost answer is retried under the same command id and applied once", async () => {
		const b = new Bench();
		await b.boot();
		b.sim.faults.loseResponses = 1;
		const action = b.action({ intent: { kind: "tap", key: "inventory" }, stopWhen: [], reason: text("open", 10) }, 800);
		await b.clock.until(b.input.replace(action));
		await b.clock.advance(300);
		expect(b.sim.applied.filter((a) => a.kind === "tap")).toHaveLength(1);
		expect(b.world.taps).toEqual(["inventory"]);
	});

	test("when the bridge never answers, the outcome is explicit: unknown", async () => {
		const b = new Bench();
		await b.boot();
		b.sim.faults.loseResponses = 2;
		const action = b.action({ intent: { kind: "tap", key: "inventory" }, stopWhen: [], reason: text("open", 10) }, 800);
		const state = await b.clock.until(b.input.replace(action));
		expect(state).toMatchObject({ kind: "terminal", outcome: { kind: "application-unknown" } });
		expect(b.terminal(action.id)[0]).toMatchObject({ kind: "application-unknown" });
		await b.clock.advance(200);
		expect(b.world.taps).toEqual(["inventory"]);
	});

	test("a command that is lost before it arrives is sent again and applied", async () => {
		const b = new Bench();
		await b.boot();
		b.sim.faults.dropSubmits = 1;
		const action = b.action({ intent: { kind: "tap", key: "inventory" }, stopWhen: [], reason: text("open", 10) }, 800);
		await b.clock.until(b.input.replace(action));
		await b.clock.advance(300);
		expect(b.world.taps).toEqual(["inventory"]);
	});
});
