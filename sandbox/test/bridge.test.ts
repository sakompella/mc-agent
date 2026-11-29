import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { VirtualClock } from "./sim/virtual-clock.ts";
import type { AcceptedAction, EventBody, MotorIntent } from "../src/bridge/domain.ts";
import { degrees } from "../src/bridge/domain.ts";
import { bootId, bridgeInstant, commandId, controlSessionId, fence as fenceOf, instant, mintId, observationId, sessionId } from "../src/bridge/ids.ts";
import { InputController } from "../src/bridge/input-controller.ts";
import { checkBridgeLog, GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import type { BridgeFrameRef, BridgeKey } from "../src/bridge/port.ts";

const SESSION = sessionId("s");

const OFFSET = 7_000_000;

class Bench {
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

const hold = (...keys: BridgeKey[]): MotorIntent => ({ kind: "keys", keys: keys.length === 0 ? ["forward"] : keys });

const look = (yaw = 15): MotorIntent => ({ kind: "look", yaw: degrees(yaw), pitch: degrees(0) });

const tap: MotorIntent = { kind: "tap", key: "inventory" };

const forwardKeys = (b: Bench) => b.sim.heldKeys;

describe("the simulated bridge keeps the rules of the real protocol", () => {
	test("a command carries the generation of its session: before acquire and after a revoke it is refused", async () => {
		const b = new Bench();
		void b.sim.start();
		await b.clock.advance(100);
		b.frame = { boot: b.sim.boot, seq: 1 };

		const refused = (
			await b.clock.until(
				b.sim.submit({
					session: controlSessionId("none"),
					generation: 1,
					sequence: 1,
					commandId: commandId("c1"),
					sourceFrame: b.frame,
					deadline: bridgeInstant(b.clock.now() + OFFSET + 500),
					input: { kind: "hold", keys: ["forward"] },
				}),
			)
		).unwrap("r");

		expect(refused).toMatchObject({ result: "rejected", reason: "stale-generation" });
	});

	test("a held key is released at its deadline, a repeated command id gets its first receipt, and nothing is applied twice", async () => {
		const b = new Bench();
		await b.boot();
		const { session, generation } = b.lease();

		const command = {
			session,
			generation,
			sequence: 1,
			commandId: commandId("c1"),
			sourceFrame: b.frame,
			deadline: bridgeInstant(b.clock.now() + OFFSET + 300),
			input: { kind: "hold", keys: ["forward"] } as const,
		};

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

	test("a same-clock revoke does not report the previous release while keys await the next tick", async () => {
		const clock = new VirtualClock(0);
		const sim = new GameSim({ clock, world: new World(), transportMs: 0, bridgeOffsetMs: OFFSET });
		void sim.start();
		const session = (await clock.until(sim.acquire(SESSION))).unwrap("session");
		const frame = (await clock.until(sim.newestFrame())).unwrap("frame")!;

		const submit = async (sequence: number) =>
			clock.until(
				sim.submit({
					session: session.id,
					generation: session.generation,
					sequence,
					commandId: commandId(`hold-${sequence}`),
					sourceFrame: frame.ref,
					deadline: bridgeInstant(OFFSET + 2000),
					input: { kind: "hold", keys: ["forward"] },
				}),
			);

		await submit(1);
		await clock.advance(50 - clock.now());
		await submit(2);
		await clock.advance(100 - clock.now());
		expect(sim.heldKeys).toEqual(["forward"]);
		const receipt = (await clock.until(sim.revoke(session.id, session.generation + 1))).unwrap("revoke");
		const pending = (await clock.until(sim.status(session.id))).unwrap("pending");
		expect(pending.held).toEqual(["forward"]);
		expect(pending.releasedAt).toBeNull();
		await clock.advance(150 - clock.now());
		const released = (await clock.until(sim.status(session.id))).unwrap("released");
		expect(released.held).toEqual([]);
		expect(released.releasedAt).toBe(bridgeInstant(OFFSET + 150));
		expect(released.releasedAt!).toBeGreaterThan(receipt.installedAt);
		sim.stop();
	});

	test("a command whose deadline has passed is refused and never applied, and a bad sequence is refused", async () => {
		const b = new Bench();
		await b.boot();
		const { session, generation } = b.lease();
		const base = { session, generation, sourceFrame: b.frame, input: { kind: "hold", keys: ["forward"] } as const };
		const late = (await b.clock.until(b.sim.submit({ ...base, sequence: 1, commandId: commandId("late"), deadline: bridgeInstant(b.clock.now() + OFFSET - 10) }))).unwrap("late");
		expect(late).toMatchObject({ result: "rejected", reason: "expired" });
		const ok = (await b.clock.until(b.sim.submit({ ...base, sequence: 5, commandId: commandId("ok"), deadline: bridgeInstant(b.clock.now() + OFFSET + 200) }))).unwrap("ok");
		expect(ok.result).toBe("admitted");
		const reused = (await b.clock.until(b.sim.submit({ ...base, sequence: 4, commandId: commandId("reused"), deadline: bridgeInstant(b.clock.now() + OFFSET + 200) }))).unwrap("reused");
		expect(reused).toMatchObject({ result: "rejected", reason: "bad-sequence" });
		await b.clock.advance(300);
		expect(b.sim.applied.map((a) => a.commandId)).not.toContain("late");
	});

	test("a revoke installs its fence at once, drops queued input, releases held keys at the next tick, and bars older generations", async () => {
		const b = new Bench();
		await b.boot();
		const { session, generation } = b.lease();
		await b.clock.until(
			b.sim.submit({
				session,
				generation,
				sequence: 1,
				commandId: commandId("h"),
				sourceFrame: b.frame,
				deadline: bridgeInstant(b.clock.now() + OFFSET + 2000),
				input: { kind: "hold", keys: ["forward"] },
			}),
		);
		await b.clock.advance(120);
		expect(forwardKeys(b)).toEqual(["forward"]);
		const receipt = (await b.clock.until(b.sim.revoke(session, generation + 1))).unwrap("revoke");
		expect(receipt.generation).toBe(generation + 1);

		const old = (
			await b.clock.until(
				b.sim.submit({
					session,
					generation,
					sequence: 2,
					commandId: commandId("old"),
					sourceFrame: b.frame,
					deadline: bridgeInstant(b.clock.now() + OFFSET + 500),
					input: { kind: "hold", keys: ["back"] },
				}),
			)
		).unwrap("old");

		expect(old).toMatchObject({ result: "rejected", reason: "stale-generation" });
		await b.clock.advance(80);
		expect(forwardKeys(b)).toEqual([]);
		expect(checkBridgeLog(b.sim, 60)).toEqual([]);
	});

	test("a queued hold that the tick applies in the millisecond a revoke installs was applied before it, and the log check says so", async () => {
		const b = new Bench();
		await b.boot();
		const { session, generation } = b.lease();
		await b.clock.until(
			b.sim.submit({
				session,
				generation,
				sequence: 1,
				commandId: commandId("h"),
				sourceFrame: b.frame,
				deadline: bridgeInstant(b.clock.now() + OFFSET + 2000),
				input: { kind: "hold", keys: ["forward"] },
			}),
		);
		const nextTick = Math.ceil((b.clock.now() + 5) / 50) * 50;
		await b.clock.advance(nextTick - 4 - b.clock.now());
		await b.clock.until(b.sim.revoke(session, generation + 1));
		const [applied] = b.sim.applied;
		expect(applied?.commandId).toBe(commandId("h"));
		expect(b.sim.revokes.at(-1)?.installedAt).toBe(applied?.appliedAt);
		expect(checkBridgeLog(b.sim, 60)).toEqual([]);
	});

	test("a bridge restart changes its boot id, forgets commands and releases keys; a frame from the old boot is refused", async () => {
		const b = new Bench();
		await b.boot();
		const before = b.sim.boot;
		b.sim.restart();
		expect(b.sim.boot).not.toBe(before);

		const refused = (
			await b.clock.until(
				b.sim.submit({
					session: b.lease().session,
					generation: 1,
					sequence: 1,
					commandId: commandId("c"),
					sourceFrame: b.frame,
					deadline: bridgeInstant(b.clock.now() + OFFSET + 500),
					input: { kind: "release" },
				}),
			)
		).unwrap("r");

		expect(refused.result).toBe("rejected");
	});
});

describe("the input controller", () => {
	test("a hold that expires after admission but before its first lease settles replace", async () => {
		const b = new Bench();
		await b.boot();
		const action = b.action(hold(), 2);
		let now = b.clock.now();

		b.clock.now = () => now++;
		const state = await b.clock.until(b.replace(action), 100);

		expect(state).toMatchObject({ kind: "terminal", id: action.id, outcome: { kind: "expired" } });
		expect(b.terminal(action.id)).toEqual([{ kind: "expired" }]);
		expect(b.sim.applied).toEqual([]);
		expect(b.input.inspect().hold).toBeNull();
	});

	test("a hold is leased in short pieces and ends at its own hard deadline, with the bridge's clock a week away from ours", async () => {
		const b = new Bench();
		await b.boot();
		const action = b.action(hold(), 1000);
		await b.clock.until(b.replace(action));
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

	test("a newer hold replaces the running one, and an action under an older fence is refused before it reaches the bridge", async () => {
		const b = new Bench();
		await b.boot();
		const first = b.action(hold("forward"), 1000);
		await b.clock.until(b.replace(first));
		await b.clock.advance(300);
		const second = b.action(hold("back"), 400);
		await b.clock.until(b.replace(second));
		expect(b.terminal(first.id)).toEqual([{ kind: "superseded", by: second.id }]);
		await b.clock.until(b.input.stop(fenceOf(5), "safety"));
		const stale = b.action(hold("forward"), 400, 2);
		const sent = b.sim.applied.length;
		await b.clock.until(b.replace(stale));
		expect(b.terminal(stale.id)).toEqual([{ kind: "rejected", reason: "stale-fence" }]);
		expect(b.sim.applied.length).toBe(sent);
		expect(b.terminal(second.id)).toEqual([{ kind: "cancelled", reason: "safety" }]);
		await b.clock.advance(400);
		expect(forwardKeys(b)).toEqual([]);
		expect(checkBridgeLog(b.sim, 120)).toEqual([]);
	});

	test("a hold that replaces another holds only its own keys", async () => {
		const b = new Bench();
		await b.boot();
		await b.clock.until(b.replace(b.action(hold("forward", "jump"), 5000)));
		await b.clock.advance(300);
		expect([...forwardKeys(b)].sort()).toEqual(["forward", "jump"]);
		await b.clock.until(b.replace(b.action(hold("forward"), 5000)));
		await b.clock.advance(300);
		expect(forwardKeys(b)).toEqual(["forward"]);
		expect(checkBridgeLog(b.sim, 120)).toEqual([]);
	});

	test("an action that waits on a clock resync is refused if a stop of its fence lands meanwhile, and nothing of it reaches the bridge", async () => {
		const b = new Bench();
		await b.boot();
		await b.clock.advance(31_000);
		const action = b.action(hold(), 1000);
		const sent = b.sim.applied.length;
		const first = b.replace(action);
		await b.clock.until(b.input.stop(fenceOf(2), "safety"));
		expect(await b.clock.until(first)).toMatchObject({ kind: "terminal", outcome: { kind: "rejected", reason: "stale-fence" } });
		await b.clock.advance(300);
		expect(b.sim.applied.length).toBe(sent);
	});

	test("a hold whose first submit is lost sends no retry once a stop of its fence has moved the generation", async () => {
		const b = new Bench();
		await b.boot();
		b.sim.faults.dropSubmits = 1;
		b.sim.faults.extraTransportMs = 100;
		const action = b.action(hold(), 1000);
		const sent = b.sim.applied.length;
		const first = b.replace(action);
		await b.clock.settle();
		b.sim.faults.extraTransportMs = 0;
		await b.clock.until(b.input.stop(fenceOf(2), "safety"));
		expect(await b.clock.until(first)).toMatchObject({ kind: "terminal", outcome: { kind: "cancelled", reason: "safety" } });
		await b.clock.advance(300);
		expect(b.sim.applied.length).toBe(sent);
	});

	test("a stop that lands before the bridge answers the first command still settles replace, with the action's terminal state", async () => {
		const b = new Bench();
		await b.boot();
		const action = b.action(hold(), 1000);
		const first = b.replace(action);
		await b.clock.until(b.input.stop(fenceOf(5), "safety"));
		const state = await b.clock.until(first, 1000);
		expect(state).toMatchObject({ kind: "terminal", id: action.id, outcome: { kind: "cancelled", reason: "safety" } });
	});

	test("a newer action that supersedes one before its first answer settles the older replace", async () => {
		const b = new Bench();
		await b.boot();
		const first = b.action(hold("forward"), 1000);
		const older = b.replace(first);
		const second = b.action(hold("back"), 400);
		await b.clock.until(b.replace(second));
		const state = await b.clock.until(older, 1000);
		expect(state).toMatchObject({ kind: "terminal", id: first.id, outcome: { kind: "superseded", by: second.id } });
	});

	test("a refused hold still ends the hold it replaces: its keys let go within a lease and its slot is empty", async () => {
		const b = new Bench();
		await b.boot();
		const running = b.action(hold(), 5000);
		await b.clock.until(b.replace(running));
		await b.clock.advance(300);
		expect(forwardKeys(b)).toEqual(["forward"]);
		const gone = observationId("gone");
		b.forgotten.add(gone);
		const refused = { ...b.action(hold("back"), 1000), basedOn: gone };
		const state = await b.clock.until(b.replace(refused));
		expect(state).toMatchObject({ kind: "terminal", outcome: { kind: "rejected", reason: "stale-frame" } });
		expect(b.terminal(running.id)).toEqual([{ kind: "superseded", by: refused.id }]);
		await b.clock.advance(300);
		expect(forwardKeys(b)).toEqual([]);
		expect(b.input.inspect()).toMatchObject({ hold: null, pulse: null });
	});

	test("an action whose fence is stale ends nothing: newer input keeps running", async () => {
		const b = new Bench();
		await b.boot();
		await b.clock.until(b.input.stop(fenceOf(2), "request"));
		const running = b.action(hold(), 5000, 2);
		await b.clock.until(b.replace(running));
		await b.clock.advance(300);
		const late = b.action(hold("back"), 1000, 1);
		const state = await b.clock.until(b.replace(late));
		expect(state).toMatchObject({ kind: "terminal", outcome: { kind: "rejected", reason: "stale-fence" } });
		await b.clock.advance(300);
		expect(forwardKeys(b)).toEqual(["forward"]);
		expect(b.terminal(running.id)).toEqual([]);
	});

	test("a lost answer is retried under the same command id and applied once", async () => {
		const b = new Bench();
		await b.boot();
		b.sim.faults.loseResponses = 1;
		await b.clock.until(b.replace(b.action(tap, 800)));
		await b.clock.advance(300);
		expect(b.sim.applied.filter((a) => a.kind === "tap")).toHaveLength(1);
		expect(b.world.taps).toEqual(["inventory"]);
	});

	test("when the bridge never answers, the outcome is explicit: unknown", async () => {
		const b = new Bench();
		await b.boot();
		b.sim.faults.loseResponses = 2;
		const action = b.action(tap, 800);
		const state = await b.clock.until(b.replace(action));
		expect(state).toMatchObject({ kind: "terminal", outcome: { kind: "application-unknown" } });
		expect(b.terminal(action.id)[0]).toMatchObject({ kind: "application-unknown" });
		await b.clock.advance(200);
		expect(b.world.taps).toEqual(["inventory"]);
	});

	test("a command that is lost before it arrives is sent again and applied", async () => {
		const b = new Bench();
		await b.boot();
		b.sim.faults.dropSubmits = 1;
		await b.clock.until(b.replace(b.action(tap, 800)));
		await b.clock.advance(300);
		expect(b.world.taps).toEqual(["inventory"]);
	});
});

describe("the input controller's two slots", () => {
	test("a look goes out once beside a running hold, and the hold keeps its keys and its lease loop", async () => {
		const b = new Bench();
		await b.boot();
		const walk = b.action(hold(), 1000);
		await b.clock.until(b.replace(walk));
		await b.clock.advance(200);
		const turn = b.action(look(), 600);
		await b.clock.until(b.replace(turn));
		await b.clock.advance(200);
		expect(b.sim.applied.filter((a) => a.kind === "look")).toHaveLength(1);
		expect(forwardKeys(b)).toEqual(["forward"]);
		expect(b.terminal(walk.id)).toEqual([]);
		expect(b.terminal(turn.id)).toEqual([{ kind: "expired" }]);
		await b.clock.advance(800);
		expect(b.terminal(walk.id)).toEqual([{ kind: "expired" }]);
		expect(checkBridgeLog(b.sim, 120)).toEqual([]);
	});

	test("a pulse that replaces one not yet applied ends it as superseded, and a stop of the fence ends both slots", async () => {
		const b = new Bench();
		await b.boot();
		const walk = b.action(hold(), 1000);
		await b.clock.until(b.replace(walk));
		b.sim.faults.extraTransportMs = 300;
		const first = b.action(look(15), 600);
		const older = b.replace(first);
		const second = b.action(look(-15), 600);
		const newer = b.replace(second);
		await b.clock.until(older, 1000);
		expect(b.terminal(first.id)).toEqual([{ kind: "superseded", by: second.id }]);
		await b.clock.until(b.input.stop(fenceOf(3), "operator-stop"));
		await b.clock.until(newer, 2000);
		expect(b.terminal(walk.id)).toEqual([{ kind: "cancelled", reason: "operator-stop" }]);
		expect(b.terminal(second.id)).toEqual([{ kind: "cancelled", reason: "operator-stop" }]);
		expect(b.input.inspect()).toMatchObject({ hold: null, pulse: null });
	});
});

const HELD: readonly BridgeKey[] = ["forward", "back", "left", "right", "jump", "sneak", "sprint", "attack", "use"];

describe("a hold at the bridge", () => {
	test("keeps exactly its keys down without a gap through every lease renewal until its own end, is reported running once, then lets go", () =>
		hegel.testAsync(
			async (tc) => {
				const keys = [...new Set([tc.draw(gs.sampledFrom(HELD)), ...tc.draw(gs.arrays(gs.sampledFrom(HELD), { maxSize: 3 }))])].sort();
				const durationMs = tc.draw(gs.integers({ minValue: 250, maxValue: 5000 }));
				const b = new Bench();
				await b.boot();
				const action = b.action({ kind: "keys", keys }, durationMs);
				await b.clock.until(b.replace(action));
				await b.clock.advance(60);
				const wrong: number[] = [];

				while (b.clock.now() < action.validUntil - 60) {
					if ([...b.sim.heldKeys].sort().join("+") !== keys.join("+")) wrong.push(b.clock.now());
					await b.clock.advance(20);
				}

				expect(wrong).toEqual([]);
				expect(b.sim.holds.every((h) => h.deadline - h.from <= 260)).toBe(true);
				expect(b.events.filter((e) => e.kind === "action" && e.state.kind === "running")).toHaveLength(1);
				await b.clock.advance(400);
				expect(b.sim.heldKeys).toEqual([]);
				expect(b.terminal(action.id)).toEqual([{ kind: "expired" }]);
				expect(checkBridgeLog(b.sim, 120)).toEqual([]);
			},
			{ testCases: 12 },
		));
});
