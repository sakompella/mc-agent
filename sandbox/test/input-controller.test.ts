import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { fence as fenceOf, observationId } from "../src/bridge/ids.ts";
import { checkBridgeLog } from "./sim/bridge-log.ts";
import type { BridgeKey } from "../src/bridge/port.ts";

import { Bench, hold, look, tap, forwardKeys } from "./input-bench.ts";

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

	test("a stop the bridge took but whose answer was lost does not refuse the input that comes after it", async () => {
		const b = new Bench();
		await b.boot();
		b.sim.faults.loseStopResponses = 1;
		expect(await b.clock.until(b.input.stop(fenceOf(2), "safety"))).toBeNull();
		expect(b.sim.revokes).toHaveLength(1);
		const [first, beside] = [b.action(hold(), 600, 2), b.action(look(), 600, 2)];
		const states = await b.clock.until(Promise.all([b.replace(first), b.replace(beside)]));

		expect(states).toMatchObject([{ kind: "admitted" }, { kind: "admitted" }]);
		await b.clock.advance(300);
		expect(forwardKeys(b)).toEqual(["forward"]);
		expect(checkBridgeLog(b.sim, 120)).toEqual([]);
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
	test.each(["dropSubmits", "loseResponses"] as const)("a hold refresh whose send fails (%s) is sent again before a look submitted meanwhile, and the hold lasts to its end", async (fault) => {
		const b = new Bench();
		await b.boot();
		const walk = b.action(hold(), 1000);
		await b.clock.until(b.replace(walk));
		b.sim.faults[fault] = 1;

		while (b.sim.faults[fault] > 0) await b.clock.advance(1);
		const turn = b.action(look(), 600);
		await b.clock.until(b.replace(turn));
		await b.clock.advance(1100);
		const applied: string[] = b.sim.applied.map((a) => a.commandId);
		expect(applied).toContain(`${walk.id}.2`);
		expect(applied.indexOf(`${walk.id}.2`)).toBeLessThan(applied.indexOf(`${turn.id}.1`));
		expect(new Set(applied).size).toBe(applied.length);
		expect(b.terminal(turn.id)).toEqual([{ kind: "expired" }]);
		expect(b.terminal(walk.id)).toEqual([{ kind: "expired" }]);
		expect(checkBridgeLog(b.sim, 120)).toEqual([]);
	});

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

	test.each([
		["tap", tap],
		["hold", hold()],
	] as const)("a %s whose status poll was in flight when a stop cancelled it reports nothing after its cancellation", async (_, intent) => {
		const b = new Bench();
		await b.boot();
		const gate = Promise.withResolvers<void>();
		const status = b.sim.status.bind(b.sim);

		b.sim.status = async (session) => {
			await gate.promise;

			return status(session);
		};

		const action = b.action(intent, 800);
		await b.clock.until(b.replace(action));
		await b.clock.advance(50);
		const stopped = b.input.stop(fenceOf(5), "safety");
		await b.clock.advance(10);
		gate.resolve();
		await b.clock.until(stopped);
		await b.clock.advance(1000);
		const after = b.events.slice(b.events.findIndex((e) => e.kind === "action" && e.action === action.id && e.state.kind === "terminal") + 1);
		expect(b.terminal(action.id)).toEqual([{ kind: "cancelled", reason: "safety" }]);
		expect(after.filter((e) => e.kind === "action" && e.action === action.id)).toEqual([]);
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
